import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResearchService } from '../src/research/service.js';
import { projectMemorySearchTool, projectMemoryTool } from '../src/research/tools.js';
import { runParallelWithResearch, runSearchWithResearch } from '../src/research/orchestrator.js';
import { formatToolResponse } from '../src/response.js';
import { SearchCache } from '../src/research/searchCache.js';
import { WordIndex } from '../src/research/anyWords.js';

describe('fast search', () => {
  let root: string, service: ResearchService;
  const open = () => new ResearchService({ enabled: true, root, endpoint: 'mem://', vectorModel: '', fastSearch: true });
  const record = (id: string, body: string, fields: Record<string, unknown> = {}) => ({ project_id: 'p', kind: 'method' as const, operation: 'create' as const,
    asset_id: id, idempotency_key: id, expected_revision: 0, body, fields: { title: id, ...fields } });
  const titles = async (query: string, variants: string[] = [], filters?: Record<string, unknown>) =>
    (await service.searchBatch('p', query, variants, 10, [], undefined, filters as never)).results.map(row => row.title);
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'surf-fast-')); service = open(); await service.createProject('P', 'p'); });
  afterEach(async () => { vi.restoreAllMocks(); await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });

  it('finds functions, loose code, settings and records in one search', async () => {
    const source = join(root, 'repo'); mkdirSync(source);
    writeFileSync(join(source, 'merge.ts'), 'const windowPolicyMinutes = "the rolling maintenance window lasts ninety minutes";\nexport function mergeIntervals(rows: number[][]): number[][] {\n  return rows.sort((a, b) => a[0] - b[0]);\n}\n');
    writeFileSync(join(source, 'limits.json'), '{"tenant_quota": 42}\n');
    await service.indexProject({ project_id: 'p', roots: [{ label: 'repo', path: source }] });
    await service.writeCatalogRecord(record('retry-decision', 'We cap the retries of the import at five.'));
    await service.waitForIdle();
    expect((await titles('merge intervals'))[0]).toContain('mergeIntervals');
    expect((await titles('rolling maintenance window'))[0]).toContain('merge.ts');
    expect((await titles('tenant quota'))[0]).toContain('limits.json');
    expect((await titles('retries of the import')).join()).toContain('retry-decision');
    // The caller's English variant finds English text for a Korean question.
    expect((await titles('가져오기 재시도 횟수 제한', ['cap on import retries'])).join()).toContain('retry-decision');
    expect((await titles('merge intervals', [], { source_families: ['document', 'graph'] })).join()).not.toContain('mergeIntervals');
  });

  it('says that code is missing until its texts are written, and waits for them when asked', async () => {
    const source = join(root, 'repo'); mkdirSync(source);
    writeFileSync(join(source, 'probe.ts'), 'export const probe_index_token = 1;');
    await service.indexProject({ project_id: 'p', roots: [{ label: 'repo', path: source }] });
    expect((await service.searchBatch('p', 'probe_index_token', [], 5)).degraded_lanes).toContain('bm25');
    const args = { project_id: 'p', limit: 5, retrieval_mode: 'hybrid' as const }, page = { title: 'Page', url: 'https://example.com/page', description: 'text' };
    const single = await runSearchWithResearch({ ...args, query: 'probe' }, service, async () => formatToolResponse({ results: [page] }));
    const several = await runParallelWithResearch({ ...args, queries: ['probe'] }, service, async () => formatToolResponse({ results: [{ query: 'probe', results: [page] }] }));
    for (const answer of [single, several]) expect(answer.structuredContent?.meta).toMatchObject({ research_degraded: expect.arrayContaining(['local_retrieval_partial']) });
    const reply = await projectMemoryTool({ action: 'rebuild', project_id: 'p', roots: [{ label: 'repo', path: source }], wait_for_completion: true } as never, service);
    expect(reply.structuredContent?.memory).toContain('Status: ready');
    const found = await service.searchBatch('p', 'probe_index_token', [], 5);
    expect(found.degraded_lanes).toEqual([]);
    expect(found.results[0].title).toContain('probe.ts');
  });

  it('gives a web search the stored knowledge of several projects without building their combined graph', async () => {
    const source = join(root, 'repo'); mkdirSync(source);
    writeFileSync(join(source, 'merge.ts'), 'export function mergeIntervals(rows: number[][]): number[][] {\n  return rows.sort((a, b) => a[0] - b[0]);\n}\n');
    await service.createProject('Q', 'q');
    await service.indexProject({ project_id: 'q', roots: [{ label: 'repo', path: source }] });
    await service.writeCatalogRecord(record('retry-decision', 'We cap the retries of the import at five.'));
    await service.recordAssertion({ project_id: 'q', subject: 'importer', predicate: 'retry_limit', value: 'seven retries', source: 'explicit' });
    await service.waitForIdle();
    const combined = vi.spyOn(service, 'exportGraphProjection');
    const code = await service.searchStored('p', 'where are the intervals merged', [], 5, ['q']);
    expect(code.bm25[0]).toMatchObject({ project_ids: ['q'], source_family: 'code' });
    const found = await service.searchStored('p', 'how many retries', [], 5, ['q']);
    expect(found.bm25.map(row => row.title)).toContain('retry-decision');
    expect(found.graph.flatMap(row => row.project_ids)).toContain('q');
    expect(found.degraded_lanes).toEqual([]);
    // Another wording reaches the stored code in both web tools; Google gets only the query.
    const args = { project_id: 'q', limit: 5, retrieval_mode: 'hybrid' as const }, live = vi.fn(async () => formatToolResponse({ results: [] }));
    const titles = (rows: unknown) => (rows as Array<{ title: string }>).map(row => row.title).join();
    const search = async (query: string, query_variants?: string[]) => titles((await runSearchWithResearch({ ...args, query, query_variants }, service, live)).structuredContent?.results);
    expect(await search('바다코끼리')).not.toContain('mergeIntervals');
    expect(await search('바다코끼리', ['merge intervals'])).toContain('mergeIntervals');
    // Known Korean terms need no English wording.
    expect(await search('구간을 병합하는 함수')).toContain('mergeIntervals');
    const queries = ['바다코끼리', '다른 질문'], groups = await runParallelWithResearch({ ...args, queries, query_variants: [['merge intervals'], []] }, service,
      async () => formatToolResponse({ results: queries.map(query => ({ query, results: [] })) }));
    const [first, second] = groups.structuredContent?.results as Array<{ results: unknown }>;
    expect(titles(first.results)).toContain('mergeIntervals');
    expect(titles(second.results)).not.toContain('mergeIntervals');
    // Only a question without any English wording comes back with advice.
    const hint = async (query: string, query_variants?: string[]) => ((await runSearchWithResearch({ ...args, query, query_variants }, service, live)).structuredContent?.meta as { search_hint?: string }).search_hint;
    expect(await hint('구간 병합')).toContain('query_variants');
    expect(await hint('구간 병합', ['merge intervals'])).toBeUndefined();
    expect(await hint('merge café intervals')).toBeUndefined();
    expect((groups.structuredContent?.meta as { search_hint?: string }).search_hint).toContain('query_variants');
    const stored = async (input: Record<string, unknown>) => ((await projectMemorySearchTool({ project_id: 'q', ...input }, service)).structuredContent?.meta as { search_hint?: string }).search_hint;
    expect(await stored({ query: '구간 병합' })).toContain('query_variants');
    expect(await stored({ queries: [{ id: 'a', query: '구간 병합', query_variants: ['merge intervals'] }] })).toBeUndefined();
    // Live pages keep half of the places however many stored items match.
    for (let n = 0; n < 12; n++) await service.writeCatalogRecord(record(`note-${n}`, `Import retries, note ${n}.`));
    await service.waitForIdle();
    const pages = Array.from({ length: 10 }, (_, n) => ({ title: `Page ${n}`, url: `https://example.com/${n}`, description: 'import retries' }));
    const mixed = await runSearchWithResearch({ ...args, project_id: 'p', limit: 10, query: 'import retries' }, service, async () => formatToolResponse({ results: pages }));
    expect((mixed.structuredContent?.results as Array<{ url: string }>).filter(row => row.url.startsWith('https://example.com/'))).toHaveLength(5);
    // Saving a page may refresh the graph of its own project in the background.
    expect(combined.mock.calls.filter(([ids]) => ids.length > 1)).toEqual([]);
  });

  it('follows writes, replaced texts and corrected facts without a new index', async () => {
    await service.writeCatalogRecord(record('first', 'The first note is about walruses.'));
    await service.waitForIdle();
    expect((await titles('walruses')).join()).toContain('first');
    await service.writeCatalogRecord(record('second', 'The second note is about narwhals.'));
    await service.writeCatalogRecord({ ...record('first', 'The first note is about belugas.'), operation: 'patch', idempotency_key: 'first-2', expected_revision: 1 });
    await service.waitForIdle();
    expect((await titles('narwhals')).join()).toContain('second');
    expect((await titles('belugas')).join()).toContain('first');
    await service.recordAssertion({ project_id: 'p', subject: 'ZETA_LIMIT', predicate: 'value_is', value: 'seventeen', source: 'explicit' });
    const result = await service.searchBatch('p', 'ZETA_LIMIT', [], 10);
    expect(result.results.some(row => row.content.includes('seventeen'))).toBe(true);
    expect(result.completed_lanes).toEqual(expect.arrayContaining(['exact', 'bm25', 'graph']));
  });

  it('resumes the other projects when a forgotten one has unfinished jobs', async () => {
    await service.createProject('Q', 'q');
    const store = service.maintenanceStore(), now = new Date().toISOString();
    for (const [id, project, kind, schema] of [['a', 'q', 'graph_projection', 'graph-v3'], ['b', 'p', 'retrieval_index', 'retrieval-v1-document-384']]) {
      await store.putKnowledgeJob({ job_id: id, job_key: id, project_id: project, kind, status: 'queued', source_hash: id, schema_version: schema,
        algorithm_version: 'x', affected_source_ids: [], attempts: 0, revision: 1, created_at: now, updated_at: now } as never);
    }
    await store.forgetProject('q', now);
    (service as unknown as { recoveredDirtyProjects: boolean }).recoveredDirtyProjects = false;
    await service.listProjects();
    await service.waitForIdle();
    expect([(await store.getKnowledgeJob('a'))?.status, (await store.getKnowledgeJob('b'))?.status]).toEqual(['cancelled', 'cancelled']);
  });
});

it('keeps an index on disk, reads it once for parallel callers and drops the least used one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'surf-cache-'));
  const make = () => new SearchCache<{ words: WordIndex }>({ kind: 'k', dir, maxBytes: 1, minSavedBytes: 0, bytes: () => 1,
    save: value => value.words.state, restore: saved => ({ words: WordIndex.restore(saved as never) }) });
  try {
    const build = vi.fn(async (held?: { words: WordIndex }) => held ? { value: held }
      : { value: { words: new WordIndex(2, row => ['alpha beta', 'gamma'][row]) }, save: true });
    const first = make();
    await Promise.all([first.get('a', build), first.get('a', build)]);
    expect(build.mock.calls.filter(([held]) => !held)).toHaveLength(1);
    const again = await make().get('a', build);
    expect(build.mock.calls.filter(([held]) => !held)).toHaveLength(1);
    expect(again!.words.search([['gamma']], 5).map(hit => hit.row)).toEqual([1]);
    await first.get('b', build);
    expect(first.bytes).toBe(1);
    await first.drop('a');
    expect(readdirSync(dir)).toHaveLength(1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
