import { mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalSearchHit } from '../src/research/contracts.js';
import {
  cosineSimilarity, DEFAULT_RESEARCH_VECTOR_MODEL, DEFAULT_RESEARCH_VECTOR_REVISION,
  LocalEmbeddingModel, embeddingIndexKey, type EmbeddingProvider,
} from '../src/research/dense.js';
import { ResearchService, tuneLocalQueries } from '../src/research/service.js';

function vector(first: number, second: number): number[] {
  return [first, second, ...new Array(382).fill(0)];
}

class FakeEmbeddings implements EmbeddingProvider {
  lastPassageCount = 0;
  enabled(): boolean { return true; }
  modelId(): string { return 'fake/e5-384'; }
  dimensions(): number { return 384; }
  async embedQuery(text: string): Promise<number[]> {
    return text.includes('conceptual') ? vector(1, 0) : vector(0, 1);
  }
  async embedPassages(texts: string[]): Promise<number[][]> {
    this.lastPassageCount = texts.length;
    return texts.map((text) => text.includes('semantic target') ? vector(1, 0) : vector(0, 1));
  }
}

describe('vector retrieval', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('uses E5 prefixes and validates cosine similarity', async () => {
    const seen: string[][] = [];
    const model = new LocalEmbeddingModel('multilingual-e5-small', async () => async (texts) => {
      seen.push(texts);
      return { tolist: () => texts.map(() => vector(1, 0)) };
    });

    await model.embedQuery('question');
    await model.embedQueries(['first', 'second']);
    await model.embedPassages(['evidence']);

    expect(seen).toEqual([
      ['query: question'],
      ['query: first', 'query: second'],
      ['passage: evidence'],
    ]);
    expect(cosineSimilarity(vector(1, 0), vector(1, 0))).toBe(1);
    expect(cosineSimilarity(vector(1, 0), vector(0, 1))).toBe(0);
  });

  it('includes the pinned default revision in the embedding identity', () => {
    const model = new LocalEmbeddingModel(DEFAULT_RESEARCH_VECTOR_MODEL, async () => async () => ({
      tolist: () => [],
    }));
    expect(model.modelId()).toBe(
      `${DEFAULT_RESEARCH_VECTOR_MODEL}@${DEFAULT_RESEARCH_VECTOR_REVISION}`,
    );
    expect(model.fingerprint().runtime).toBe('transformers-4.2.0-pinned-tokenizer-v1');
  });

  it('embeds duplicate inputs once and restores their original positions', async () => {
    const batches: string[][] = [];
    const model = new LocalEmbeddingModel('fake-e5', async () => async (texts) => {
      batches.push(texts);
      return { tolist: () => texts.map((text) => vector(text.endsWith('alpha') ? 1 : 0, 1)) };
    }, undefined, { batchSize: 2 });
    expect(await model.embedQueries([])).toEqual([]);
    const result = await model.embedQueries(['alpha', 'beta', 'alpha', 'beta', 'alpha']);
    expect(batches).toEqual([['query: alpha', 'query: beta']]);
    expect(result).toEqual([vector(1, 1), vector(0, 1), vector(1, 1), vector(0, 1), vector(1, 1)]);
    await model.embedQueries(['beta', 'alpha']);
    expect(batches).toHaveLength(1);
    await model.embedPassages(['alpha', 'alpha']);
    expect(batches[1]).toEqual(['passage: alpha']);
    expect(model.diagnostics().cached_vectors).toBe(3);
    await model.dispose();
  });

  it('retains duplicate results across cache eviction and coalesces concurrent inputs', async () => {
    const batches: string[][] = [];
    const model = new LocalEmbeddingModel('fake-e5', async () => async (texts) => {
      batches.push(texts);
      await new Promise<void>((resolve) => setImmediate(resolve));
      return { tolist: () => texts.map((text) => vector(Number(text.split(' ').at(-1)), 1)) };
    }, undefined, { batchSize: 8 });
    const texts = Array.from({ length: 520 }, (_, index) => `document ${index}`);
    const result = await model.embedPassages([...texts, texts[0], texts[519]]);
    expect(batches.flat()).toHaveLength(520);
    expect(result).toHaveLength(522);
    expect(result[520]).toEqual(result[0]);
    expect(result[521]).toEqual(result[519]);
    expect(model.diagnostics().cached_vectors).toBe(512);
    const count = batches.length;
    const [first, second] = await Promise.all([
      model.embedQueries(['shared 7', 'shared 7']),
      model.embedQueries(['shared 7', 'shared 7']),
    ]);
    expect(batches.slice(count)).toEqual([['query: shared 7']]);
    expect(first).toEqual(second);
    expect(first).toEqual([vector(7, 1), vector(7, 1)]);
    await model.dispose();
  });

  it('retries a failed duplicate batch without publishing partial vectors', async () => {
    let fail = true;
    const batches: string[][] = [];
    const model = new LocalEmbeddingModel('fake-e5', async () => async (texts) => {
      batches.push(texts);
      if (fail) { fail = false; throw new Error('duplicate inference failed'); }
      return { tolist: () => texts.map(() => vector(1, 0)) };
    });
    await expect(model.embedQueries(['same', 'same'])).rejects.toThrow('duplicate inference failed');
    expect(model.diagnostics().cached_vectors).toBe(0);
    expect(await model.embedQueries(['same', 'same'])).toEqual([vector(1, 0), vector(1, 0)]);
    expect(batches).toEqual([['query: same'], ['query: same']]);
    await model.dispose();
  });

  it('peeks and restores bounded passage vectors without loading the model', async () => {
    const factory = vi.fn(async () => async (texts: string[]) => ({ tolist: () => texts.map(() => vector(1, 0)) }));
    const model = new LocalEmbeddingModel('fake-e5', factory);
    expect(model.cachedPassages(['alpha'])).toEqual(new Map());
    model.rememberPassages(['alpha'], [vector(1, 0)]);
    expect([...model.cachedPassages(['alpha', 'missing', 'alpha'])]).toEqual([[0, vector(1, 0)], [2, vector(1, 0)]]);
    expect(await model.embedPassages(['alpha'])).toEqual([vector(1, 0)]);
    expect(factory).not.toHaveBeenCalled();
    expect(() => model.rememberPassages(['bad'], [[NaN]])).toThrow('embedding output mismatch');
    model.rememberPassages(Array.from({ length: 520 }, (_, index) => `body ${index}`),
      Array.from({ length: 520 }, () => vector(0, 1)));
    expect(model.diagnostics().cached_vectors).toBe(512);
    expect(model.cachedPassages(['alpha', 'body 519']).has(0)).toBe(false);
    expect(model.cachedPassages(['body 519']).get(0)).toEqual(vector(0, 1));
    await model.dispose();
    expect(model.cachedPassages(['body 519']).size).toBe(0);
  });

  it('reports embedding residency without loading the model and clears it on disposal', async () => {
    const dispose = vi.fn(async () => {});
    const factory = vi.fn(async () => Object.assign(async (texts: string[]) => ({
      tolist: () => texts.map(() => vector(1, 0)),
    }), { dispose }));
    const model = new LocalEmbeddingModel('fake-e5', factory);
    expect(model.diagnostics()).toEqual({
      loaded: false, cached_vectors: 0, inference_active: false, completed_batches: 0,
    });
    expect(factory).not.toHaveBeenCalled();
    await model.embedQuery('cached question');
    await model.embedQuery('cached question');
    expect(model.diagnostics()).toEqual({
      loaded: true, cached_vectors: 1, inference_active: false, completed_batches: 1,
    });
    await model.dispose();
    expect(dispose).toHaveBeenCalledOnce();
    expect(model.diagnostics()).toMatchObject({ loaded: false, cached_vectors: 0 });
  });

  it('bounds inference batches and serializes callers without poisoning the queue on failure', async () => {
    let active = 0;
    let peak = 0;
    let fail = true;
    const batches: string[][] = [];
    const model = new LocalEmbeddingModel('fake-e5', async () => async (texts) => {
      batches.push(texts);
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (fail) { fail = false; throw new Error('inference failed'); }
        return { tolist: () => texts.map(() => vector(1, 0)) };
      } finally {
        active--;
      }
    });
    await expect(model.embedQuery('failure')).rejects.toThrow('inference failed');
    expect(model.diagnostics()).toMatchObject({ inference_active: false, completed_batches: 0 });
    const [passages, query] = await Promise.all([
      model.embedPassages(Array.from({ length: 11 }, (_, index) => `document ${index}`)),
      model.embedQuery('question'),
    ]);
    expect(passages).toHaveLength(11);
    expect(query).toHaveLength(384);
    expect(peak).toBe(1);
    expect(batches.every((batch) => batch.length <= 8)).toBe(true);
    expect(batches.some((batch) => batch.length === 8)).toBe(true);
    const count = batches.length;
    await model.embedQuery('question');
    expect(batches).toHaveLength(count);
    await model.dispose();
  });

  it('persists each embedding batch and resumes a drained job without regenerating cached passages', async () => {
    const root = mkdtempSync(join(tmpdir(), 'surf-vector-drain-'));
    roots.push(root);
    const fixture = fileURLToPath(new URL('./fixtures/research-embedding-drain.mjs', import.meta.url));
    const reports: Array<{ batches: string[][]; vector_hits?: number; queued_vector_hits?: number }> = [];
    for (const mode of ['write', 'read']) {
      const child = spawnSync(process.execPath, [fixture, mode, root], { encoding: 'utf8', timeout: 25_000 });
      expect(child.error, child.stderr).toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
      reports.push(JSON.parse(child.stdout.trim()));
    }
    expect(reports[0].batches).toHaveLength(1);
    expect(reports[0].batches[0]).toHaveLength(4);
    expect(reports[1].batches.length).toBeGreaterThan(0);
    expect(reports[1].batches.flat().some((text) => reports[0].batches[0].includes(text))).toBe(false);
    expect(reports[1].vector_hits).toBeGreaterThan(0);
    expect(reports[1].queued_vector_hits).toBeGreaterThan(0);
  }, 30_000);

  it('adds only deterministic query variants and removes duplicates', () => {
    expect(tuneLocalQueries(
      'Find "Exact Model" in WarpQuant_v2',
      ['Exact Model', 'WarpQuant_v2', 'additional evidence'],
    )).toEqual([
      'Find "Exact Model" in WarpQuant_v2',
      'Exact Model',
      'WarpQuant_v2',
      'additional evidence',
    ]);
  });

  it('runs exact, BM25, and HNSW vector retrieval as independent families', async () => {
    const root = mkdtempSync(join(tmpdir(), 'surf-vector-'));
    roots.push(root);
    const embeddings = new FakeEmbeddings();
    const service = new ResearchService({
      enabled: true,
      root,
      endpoint: 'mem://',
      embeddingProvider: embeddings,
    });
    try {
      await service.createProject('Vector project', 'vector-project');
      await service.capture({
        tool: 'extract',
        project_id: 'vector-project',
        payload: {
          title: 'Exact Vector Document',
          url: 'https://example.com/vector',
          content: `${'neutral '.repeat(600)} semantic target contains lexicalneedle.`,
          extraction_quality: 'full_text',
        },
      });
      await service.waitForIdle();

      const exact = await service.searchFamilies('vector-project', 'Exact Vector Document', 10);
      const bm25 = await service.searchFamilies('vector-project', 'lexicalneedle', 10);
      const semantic = await service.searchFamilies('vector-project', 'conceptual alias', 10);

      expect(exact.exact.map((row) => row.title)).toContain('Exact Vector Document');
      expect(bm25.bm25.map((row) => row.title)).toContain('Exact Vector Document');
      expect(semantic.bm25).toHaveLength(0);
      expect(semantic.vector.map((row) => row.title)).toContain('Exact Vector Document');
    } finally {
      await service.close();
    }
  });

  it('compares every vector exactly in a small scope without a filtered global HNSW walk', async () => {
    const root = mkdtempSync(join(tmpdir(), 'surf-small-vector-scope-'));
    roots.push(root);
    const embeddings = new FakeEmbeddings();
    const service = new ResearchService({ enabled: true, root, endpoint: 'mem://', embeddingProvider: embeddings });
    try {
      await service.createProject('Small scope', 'small-scope');
      for (const [title, content] of [['Target', 'semantic target'], ['Distractor', 'unrelated evidence']]) {
        await service.capture({ tool: 'extract', project_id: 'small-scope',
          payload: { title, url: `https://example.com/${title}`, content, extraction_quality: 'full_text' } });
      }
      await service.waitForIdle();
      const queries = vi.spyOn(await service.store.open(), 'query');
      const hits = await service.store.searchProjectVector('small-scope', embeddingIndexKey(embeddings)!, vector(1, 0), 10);
      expect(hits.map((hit) => hit.title)).toEqual(['Target', 'Distractor']);
      expect(hits.map((hit) => hit.score)).toEqual([1, 0]);
      expect(queries.mock.calls.some(([sql]) => String(sql).includes('embedding <|'))).toBe(false);
    } finally {
      await service.close();
    }
  });

  it('preserves first-page HNSW candidates when the reranker requests a wider pool', async () => {
    const root = mkdtempSync(join(tmpdir(), 'surf-vector-page-'));
    roots.push(root);
    const service = new ResearchService({
      enabled: true,
      root,
      endpoint: 'mem://',
      embeddingProvider: new FakeEmbeddings(),
    });
    try {
      await service.createProject('Vector page', 'vector-page');
      for (let index = 0; index < 24; index++) {
        await service.capture({
          tool: 'extract',
          project_id: 'vector-page',
          payload: {
            title: `Vector page ${index}`,
            url: `https://example.com/vector-page-${index}`,
            content: `semantic target ${index}`,
            extraction_quality: 'full_text',
          },
        });
      }
      await service.waitForIdle();

      const firstPage = await service.searchFamilies('vector-page', 'conceptual alias', 10);
      const expanded = await service.searchFamilies('vector-page', 'conceptual alias', 20);
      const expandedUrls = new Set(expanded.vector.map((row) => row.url));

      expect(firstPage.vector).toHaveLength(10);
      expect(firstPage.vector.every((row) => expandedUrls.has(row.url))).toBe(true);
    } finally {
      await service.close();
    }
  });

  it('adds semantic rank without discarding multi-lane RRF consensus', async () => {
    const root = mkdtempSync(join(tmpdir(), 'surf-rerank-'));
    roots.push(root);
    const service = new ResearchService({
      enabled: true,
      root,
      endpoint: 'mem://',
      embeddingProvider: new FakeEmbeddings(),
    });
    try {
      const ranked = await service.rerankCandidates('conceptual query', [
        {
          title: 'Consensus result',
          url: 'https://example.com/consensus',
          content: 'lexical and graph evidence',
          _rrf_score: 2 / 61,
        },
        {
          title: 'Semantic result',
          url: 'https://example.com/semantic',
          content: 'semantic target',
          _rrf_score: 1 / 61,
        },
      ], 2);

      expect(ranked.map((row) => row.title)).toEqual(['Consensus result', 'Semantic result']);
      expect(ranked[0]).not.toHaveProperty('_rrf_score');
    } finally {
      await service.close();
    }
  });

  it('reranks the bounded candidate pool instead of only the first page', async () => {
    const root = mkdtempSync(join(tmpdir(), 'surf-rerank-pool-'));
    roots.push(root);
    const embeddings = new FakeEmbeddings();
    const service = new ResearchService({
      enabled: true,
      root,
      endpoint: 'mem://',
      embeddingProvider: embeddings,
    });
    try {
      const candidates = Array.from({ length: 24 }, (_, index) => ({
        title: index === 10 ? 'Semantic tail target' : `Lexical distractor ${index}`,
        url: `https://example.com/candidate-${index}`,
        content: index === 10 ? 'semantic target' : 'unrelated passage',
        _rrf_score: 1 / (61 + index),
      }));
      const ranked = await service.rerankCandidates('conceptual query', candidates, 10);

      expect(embeddings.lastPassageCount).toBe(12);
      expect(ranked.map((row) => row.title)).toContain('Semantic tail target');
    } finally {
      await service.close();
    }
  });

  it('preserves bounded lane consensus when expanded lanes add more candidates', async () => {
    const root = mkdtempSync(join(tmpdir(), 'surf-rerank-expanded-'));
    roots.push(root);
    const embeddings = new FakeEmbeddings();
    const service = new ResearchService({
      enabled: true,
      root,
      endpoint: 'mem://',
      embeddingProvider: embeddings,
      fastSearch: false,
    });
    const hit = (title: string, family: LocalSearchHit['retrieval_family']): LocalSearchHit => ({
      title,
      url: `https://example.com/${title.toLowerCase().replaceAll(' ', '-')}`,
      description: title,
      document_id: title,
      content: title === 'Bounded semantic target' ? 'semantic target' : 'unrelated passage',
      score: 1,
      project_ids: ['expanded-pool'],
      source_family: 'document',
      retrieval_family: family,
    });
    try {
      await service.createProject('Expanded pool', 'expanded-pool');
      const shared = Array.from({ length: 8 }, (_, index) => `Shared ${index}`);
      const expanded = Array.from({ length: 10 }, (_, index) => `Expanded ${index}`);
      vi.spyOn(service, 'searchFamilies').mockImplementation(async (...args) => {
        await args[4];
        return {
        exact: [
          hit('Bounded semantic target', 'exact'),
          ...Array.from({ length: 19 }, (_, index) => hit(`Exact ${index}`, 'exact')),
        ],
        bm25: [
          ...shared.map((title) => hit(title, 'bm25')),
          hit('BM25 bounded 8', 'bm25'),
          hit('BM25 bounded 9', 'bm25'),
          ...expanded.map((title) => hit(title, 'bm25')),
        ],
        vector: [
          ...shared.map((title) => hit(title, 'vector')),
          hit('Vector bounded 8', 'vector'),
          hit('Vector bounded 9', 'vector'),
          ...expanded.map((title) => hit(title, 'vector')),
        ],
        graph: [],
        degraded_lanes: [],
        };
      });

      const baseline = await service.searchHybridBaseline(
        'expanded-pool',
        'conceptual query',
        10,
      );

      expect(embeddings.lastPassageCount).toBe(0);
      expect(baseline.map((row) => row.title)).toContain('Bounded semantic target');

      const result = await service.searchBatch(
        'expanded-pool',
        'conceptual query',
        [],
        10,
        [],
        undefined,
        { retrieval_lanes: ['exact', 'bm25', 'vector'] },
      );

      expect(embeddings.lastPassageCount).toBe(12);
      expect(result.results.map((row) => row.title)).toContain('Bounded semantic target');
    } finally {
      await service.close();
    }
  });

  it('batches query variants and reuses the primary query vector', async () => {
    class CountingEmbeddings extends FakeEmbeddings {
      queryCalls = 0;
      queryBatches = 0;

      override async embedQuery(text: string): Promise<number[]> {
        this.queryCalls++;
        return await super.embedQuery(text);
      }

      async embedQueries(texts: string[]): Promise<number[][]> {
        this.queryBatches++;
        return await Promise.all(texts.map(async (text) => await super.embedQuery(text)));
      }
    }

    const root = mkdtempSync(join(tmpdir(), 'surf-query-batch-'));
    roots.push(root);
    const embeddings = new CountingEmbeddings();
    const service = new ResearchService({
      enabled: true,
      root,
      endpoint: 'mem://',
      embeddingProvider: embeddings,
    });
    try {
      await service.createProject('Query batch', 'query-batch');
      await service.capture({
        tool: 'extract',
        project_id: 'query-batch',
        payload: {
          title: 'Batch evidence',
          url: 'https://example.com/batch',
          content: 'conceptual query lexicalneedle semantic target',
          extraction_quality: 'full_text',
        },
      });
      await service.waitForIdle();

      const result = await service.searchBatch(
        'query-batch',
        'conceptual query',
        ['lexicalneedle', 'conceptual query'],
        10,
      );

      expect(result.queries).toEqual(['conceptual query', 'lexicalneedle']);
      expect(result.results.map((row) => row.title)).toContain('Batch evidence');
      expect(embeddings.queryBatches).toBe(1);
      expect(embeddings.queryCalls).toBe(0);
      const controller = new AbortController();
      controller.abort();
      await expect(service.searchBatch(
        'query-batch',
        'cancelled query',
        [],
        10,
        [],
        controller.signal,
      )).rejects.toThrow('research search cancelled');
    } finally {
      await service.close();
    }
  });

  it('returns completed retrieval lanes when the response deadline interrupts reranking', async () => {
    const root = mkdtempSync(join(tmpdir(), 'surf-vector-'));
    roots.push(root);
    const embeddings = new FakeEmbeddings();
    const service = new ResearchService({
      enabled: true,
      root,
      endpoint: 'mem://',
      embeddingProvider: embeddings,
      fastSearch: false,
    });
    try {
      await service.createProject('Deadline query', 'deadline-query');
      for (let index = 0; index < 2; index++) {
        await service.capture({
          tool: 'extract',
          project_id: 'deadline-query',
          payload: {
            title: `Deadline evidence ${index}`,
            url: `https://example.com/deadline-${index}`,
            content: `deadline evidence semantic target ${index}`,
            extraction_quality: 'full_text',
          },
        });
      }
      await service.waitForIdle();

      let releaseRerank!: () => void;
      let enteredRerank!: () => void;
      const blocked = new Promise<void>((resolveBlocked) => { releaseRerank = resolveBlocked; });
      const entered = new Promise<void>((resolveEntered) => { enteredRerank = resolveEntered; });
      const embedPassages = embeddings.embedPassages.bind(embeddings);
      embeddings.embedPassages = async (texts: string[]) => {
        enteredRerank();
        await blocked;
        return await embedPassages(texts);
      };
      const pending = service.searchBatch(
        'deadline-query', 'deadline evidence', [], 10, [], undefined, undefined,
        true, false, 'deadline-partial', 1_000,
      );
      await entered;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_050));
      releaseRerank();

      const result = await pending;
      expect(result.partial).toBe(true);
      expect(result.results).toHaveLength(2);
      expect(result.completed_lanes).toEqual(expect.arrayContaining(['exact', 'bm25', 'vector', 'graph']));
      expect(result.incomplete_reason).toBe('response_deadline');
      expect(service.queryStatus('deadline-partial')).toMatchObject({
        status: 'partial', phase: 'complete', cancel_reason: 'response_deadline',
      });
    } finally {
      await service.close();
    }
  });
});
