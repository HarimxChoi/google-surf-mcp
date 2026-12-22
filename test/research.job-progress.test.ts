import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResearchService } from '../src/research/service.js';
import { ResearchStore } from '../src/research/store.js';
import { MAX_STALLED_ATTEMPTS, readJobHealth, retryAt } from '../src/research/jobHealth.js';
import { defaultWorkerSoftMemoryMb } from '../src/config.js';
import { buildStatus } from '../src/runtimeIdentity.js';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';

const vector = (seed: number) => Array.from({ length: 384 }, (_, i) => Math.sin(seed + i));
const items = (count: number, text = 'text') => Array.from({ length: count }, (_, i) => ({
  item_id: `document:d${i}:0`, project_id: 'p', source_family: 'document' as const, source_id: `d${i}`,
  title: `Title ${i}`, url: `https://example.com/${i}`, content_hash: `h${i}`, exact_terms: [`term${i}`, 'shared'], text: `${text} ${i}`,
}));

describe('background jobs keep their progress', () => {
  let root: string, service: ResearchService;
  const record = (n: number) => ({ project_id: 'p', kind: 'method' as const, operation: 'create' as const, asset_id: `m${n}`,
    idempotency_key: `m${n}`, expected_revision: 0, body: `Body of record ${n}`, fields: { title: `Record ${n}` } });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'surf-progress-'));
    service = new ResearchService({ enabled: true, root, endpoint: 'mem://', vectorModel: '' });
    await service.createProject('P', 'p');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  it('leaves jobs that have not started untouched when a drain is requested', async () => {
    await service.requestDrain();
    const receipts = [];
    for (let n = 0; n < 3; n++) receipts.push(await service.writeCatalogRecord(record(n)));
    const before = await Promise.all(receipts.map(row => service.jobStatus('p', row.index_job_id!)));
    await service.waitForIdle();
    const after = await Promise.all(receipts.map(row => service.jobStatus('p', row.index_job_id!)));
    expect(after.map(job => [job.status, job.attempts, job.revision])).toEqual(before.map(job => ['queued', 0, job.revision]));
  });

  it('does not index the text again after a run that stopped before publication', async () => {
    const staged = vi.spyOn(ResearchStore.prototype, 'stageDocumentChunks');
    vi.spyOn(ResearchStore.prototype, 'commitRetrievalGeneration').mockRejectedValueOnce(new Error('stopped'));
    const receipt = await service.writeCatalogRecord(record(1));
    await service.waitForIdle();
    expect((await service.jobStatus('p', receipt.index_job_id!)).status).toBe('failed');
    expect(staged).toHaveBeenCalledTimes(1);
    await service.resumeJob('p', receipt.index_job_id!);
    await service.waitForIdle();
    expect((await service.jobStatus('p', receipt.index_job_id!)).status).toBe('done');
    expect(staged).toHaveBeenCalledTimes(1);
    // A new revision is indexed again.
    await service.writeCatalogRecord({ ...record(1), operation: 'patch', idempotency_key: 'm1-2', expected_revision: 1, body: 'Changed body' });
    await service.waitForIdle();
    expect(staged).toHaveBeenCalledTimes(2);
    expect((await service.search('p', 'Changed body', 5)).length).toBeGreaterThan(0);
  });

  it('indexes a new record in the middle of a long code run', async () => {
    const order: string[] = [], source = join(root, 'repo');
    mkdirSync(source);
    for (let n = 0; n < 6; n++) writeFileSync(join(source, `f${n}.ts`), `export function part${n}(value: number): number {\n  return value + ${n};\n}\n`);
    let receipt: Awaited<ReturnType<typeof service.writeCatalogRecord>> | undefined;
    await service.close(); service = new ResearchService({ enabled: true, root, endpoint: 'mem://', vectorBatchSize: 1, fastSearch: false, embeddingProvider: {
      enabled: () => true, dimensions: () => 384, modelId: () => 'fake', embedQuery: async () => vector(0),
      embedPassages: async (texts: string[]) => {
        order.push(texts[0].includes('Body of record') ? 'record' : 'code');
        if (order.length === 2) receipt = await service.writeCatalogRecord(record(1));
        return texts.map((_, n) => vector(n));
      },
    } as never });
    await service.createProject('P', 'p');
    await service.indexProject({ project_id: 'p', roots: [{ label: 'repo', path: source }] });
    await service.waitForIdle();
    expect((await service.jobStatus('p', receipt!.index_job_id!)).status).toBe('done');
    expect(order.indexOf('record')).toBe(2);
    expect(order.filter(kind => kind === 'code')).toHaveLength(6);
  });

  it('keeps vectors whose index entry is missing and encodes equal texts once', async () => {
    const encoded: string[] = [];
    await service.close();
    service = new ResearchService({ enabled: true, root, endpoint: 'mem://', embeddingProvider: { enabled: () => true, dimensions: () => 384, modelId: () => 'fake',
      embedQuery: async () => vector(0), embedPassages: async (texts: string[]) => { encoded.push(...texts); return texts.map((_, n) => vector(n)); } } as never });
    await service.createProject('P', 'p');
    for (let n = 0; n < 3; n++) await service.writeCatalogRecord(record(n));
    await service.waitForIdle();
    const store = service.maintenanceStore(), db = await store.open();
    await db.query('DELETE retrieval_item; DELETE embedding_cache;').collect();
    encoded.length = 0;
    for (const n of [7, 8]) await service.writeCatalogRecord({ ...record(n), body: 'One text in two records' });
    await service.waitForIdle();
    expect(encoded).toEqual(['One text in two records']);
    expect(await store.listVectorItemIds('p', 'document')).toHaveLength(5);
    await db.query("DELETE (SELECT VALUE id FROM retrieval_item LIMIT 2)").collect();
    expect(await store.dropLostVectors('p')).toBe(2);
  });

  it('indexes a text again after it went back to an earlier version', async () => {
    const write = async (body: string, revision: number) => {
      await service.writeCatalogRecord({ ...record(1), body, operation: revision ? 'patch' : 'create', idempotency_key: `v${revision}`, expected_revision: revision });
      await service.waitForIdle();
      return (await service.maintenanceStore().searchProjectBm25('p', body, 5)).length;
    };
    await service.close();
    service = new ResearchService({ enabled: true, root, endpoint: 'mem://', embeddingProvider: { enabled: () => true, dimensions: () => 384, modelId: () => 'fake',
      embedQuery: async () => vector(0), embedPassages: async (texts: string[]) => texts.map((_, n) => vector(n)) } as never });
    await service.createProject('P', 'p');
    expect(await write('walrus', 0)).toBe(1);
    expect(await write('narwhal', 1)).toBe(1);
    expect(await write('walrus', 2)).toBe(1);
    expect((await service.maintenanceStore().jobHealth())).toMatchObject({ queued: 0, running: 0, failed: 0, retrying: 0 });
    const [texts] = await (await service.maintenanceStore().open()).query<[string[]]>("SELECT VALUE content_hash FROM retrieval_item WHERE project_id = 'p'").collect();
    expect(texts).toHaveLength(1);
  });

  it('keeps vectors stored under the older label usable after an update', async () => {
    let encoded = 0, fingerprint = false;
    const provider = { enabled: () => true, dimensions: () => 384, modelId: () => 'fake',
      get fingerprint() { return fingerprint ? () => ({ normalization: 'n', quantization: 'q' }) : undefined; },
      embedQuery: async () => vector(1), embedPassages: async (texts: string[]) => { encoded += texts.length; return texts.map(text => vector(text.length)); } };
    await service.close();
    service = new ResearchService({ enabled: true, root, endpoint: 'mem://', embeddingProvider: provider as never });
    await service.createProject('P', 'p');
    for (let n = 0; n < 3; n++) await service.writeCatalogRecord(record(n));
    await service.waitForIdle();
    const db = await service.maintenanceStore().open(), labels = async () => (await db.query<[string[]]>(
      'SELECT VALUE embedding_model FROM retrieval_vector').collect())[0];
    await db.query("UPDATE retrieval_vector SET embedding_model = 'fake'; UPDATE retrieval_item SET embedding_model = 'fake'").collect();
    fingerprint = true; encoded = 0;
    (service as unknown as { recoveredDirtyProjects: boolean }).recoveredDirtyProjects = false;
    await service.writeCatalogRecord(record(3));
    await service.waitForIdle();
    const found = await labels();
    expect(found).toHaveLength(4);
    expect(new Set(found).size).toBe(1);
    expect(found[0]).not.toBe('fake');
    expect(encoded).toBeLessThanOrEqual(4);
  });

  it('settles index jobs of an older format when it resumes', async () => {
    const store = service.maintenanceStore(), now = new Date().toISOString();
    for (const [n, schema, kind] of [['1', 'retrieval-v1-document-384', 'retrieval_index'], ['2', 'retrieval-v2-code-384', 'retrieval_index'], ['3', 'graph-v3', 'graph_projection']]) {
      await store.putKnowledgeJob({ job_id: `old${n}`, job_key: `old${n}`, project_id: 'p', kind, status: n === '3' ? 'running' : 'queued', source_hash: `h${n}`,
        schema_version: schema, algorithm_version: 'x', affected_source_ids: [], attempts: 0, revision: 1, created_at: now, updated_at: now } as never);
    }
    (service as unknown as { recoveredDirtyProjects: boolean }).recoveredDirtyProjects = false;
    await service.listProjects();
    await service.waitForIdle();
    expect((await Promise.all(['old1', 'old2', 'old3'].map(id => store.getKnowledgeJob(id)))).map(job => job?.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });

  it('saves a stopped index change and finishes it with the remaining items', async () => {
    const store = service.maintenanceStore(), all = items(450);
    const updates = all.map((item, n) => ({ item, embedding: vector(n) }));
    const plan = await store.planRetrievalItemDelta('p', 'document', all);
    const seen: number[] = [];
    expect(await store.commitRetrievalGeneration('p', 'document', 'g1', plan, updates, 'model', [], async done => { seen.push(done); return true; })).toBe(false);
    expect(seen).toEqual([200]);
    const rest = await store.planRetrievalItemDelta('p', 'document', all);
    expect(rest).toMatchObject({ inserted: 250, unchanged: 200, updated: 0, removed: 0 });
    expect(await store.commitRetrievalGeneration('p', 'document', 'g1', rest, updates.slice(200), 'model')).toBe(true);
    expect(await store.planRetrievalItemDelta('p', 'document', all)).toMatchObject({ inserted: 0, updated: 0, removed: 0, unchanged: 450 });
    const db = await store.open();
    const count = async (table: string) => (await db.query<[Array<{ n: number }>]>(`SELECT count() AS n FROM ${table} GROUP ALL`).collect())[0][0]?.n ?? 0;
    expect([await count('retrieval_item'), await count('retrieval_vector'), await count('retrieval_exact')]).toEqual([450, 450, 900]);
    // Changed terms replace the old ones, and removed items leave nothing behind.
    const fewer = items(2).map(item => ({ ...item, exact_terms: ['renamed'] }));
    await store.commitRetrievalGeneration('p', 'document', 'g2', await store.planRetrievalItemDelta('p', 'document', fewer), [], 'model');
    expect([await count('retrieval_item'), await count('retrieval_vector'), await count('retrieval_exact')]).toEqual([2, 2, 2]);
  });

  it('stores a new vector for an item whose text did not change', async () => {
    const store = service.maintenanceStore(), all = items(3);
    const updates = all.map((item, n) => ({ item, embedding: vector(n) }));
    await store.commitRetrievalGeneration('p', 'document', 'g1', await store.planRetrievalItemDelta('p', 'document', all), updates, 'old label');
    const plan = await store.planRetrievalItemDelta('p', 'document', all);
    expect(plan.changed_items).toHaveLength(0);
    await store.commitRetrievalGeneration('p', 'document', 'g1', plan, updates, 'new label');
    expect((await store.listRetrievalItemStates('p', 'document')).map(row => row.embedding_model)).toEqual(['new label', 'new label', 'new label']);
    const db = await store.open();
    const [labels] = await db.query<[string[]]>('SELECT VALUE embedding_model FROM retrieval_vector').collect();
    expect(labels).toEqual(['new label', 'new label', 'new label']);
  });

  it('remembers unfinished deletion of old code rows', async () => {
    const store = service.maintenanceStore();
    const symbol = (id: string) => ({ symbol_id: id, project_id: 'p', source_entry_id: 'e', name: id, kind: 'function', language: 'ts', start_line: 1, end_line: 2 }) as never;
    await store.replaceCodeStructure('p', 's1', [symbol('a')], []);
    await store.replaceCodeStructure('p', 's2', [symbol('a')], []);
    expect(await store.pruneCodeStructure('p', 's2', () => true)).toBe(false);
    expect((await store.getProject('p'))?.code_prune_pending).toBe(true);
    expect(await store.pruneCodeStructure('p', 's2')).toBe(true);
    expect((await store.getProject('p'))?.code_prune_pending).toBe(false);
    const db = await store.open();
    expect((await db.query<[string[]]>('SELECT VALUE snapshot_id FROM code_symbol').collect())[0]).toEqual(['s2']);
  });

  it('tries transient failures again with growing pauses and then stops', () => {
    const wait = (stalled_attempts: number) => Math.round((Date.parse(retryAt({ stalled_attempts }, 'exceeded the timeout: 2m', 0, 0.5)!)) / 1000);
    expect([1, 2, 3, 4].map(wait)).toEqual([1, 16, 81, 256]);
    expect(retryAt({ stalled_attempts: MAX_STALLED_ATTEMPTS }, 'exceeded the timeout')).toBeUndefined();
    expect(retryAt({ stalled_attempts: 1 }, 'retrieval source superseded')).toBeUndefined();
  });

  it('sets aside a job that was cut off too often, and only an operator starts it again', async () => {
    const receipt = await service.writeCatalogRecord(record(7));
    await service.waitForIdle();
    const store = service.maintenanceStore(), id = receipt.index_job_id!;
    await store.putKnowledgeJob({ ...(await store.getKnowledgeJob(id))!, status: 'running', stalled_attempts: MAX_STALLED_ATTEMPTS });
    (service as unknown as { recoveredDirtyProjects: boolean }).recoveredDirtyProjects = false;
    await service.listProjects();
    await service.waitForIdle();
    expect(await service.jobStatus('p', id)).toMatchObject({ status: 'failed', error: expect.stringContaining('interrupted runs') });
    await vi.waitFor(() => expect(readJobHealth(root)).toMatchObject({ queued: 0, running: 0, failed: 1, retrying: 0 }));
    expect(await service.requeueJobs({ statuses: ['failed'], dry_run: true })).toEqual({ matched: 1, requeued: 0, projects: { p: 1 } });
    await service.requeueJobs({ statuses: ['failed'] });
    await service.waitForIdle();
    expect((await service.jobStatus('p', id)).status).toBe('done');
  });

  it('requeues one job per record after a bulk cancel', async () => {
    await service.requestDrain();
    const first = await service.writeCatalogRecord(record(8));
    const second = await service.writeCatalogRecord({ ...record(8), operation: 'patch', idempotency_key: 'm8-2', expected_revision: 1, body: 'Second body' });
    const other = await service.writeCatalogRecord(record(9));
    for (const row of [first, second, other]) await service.cancelJob('p', row.index_job_id!);
    expect(await service.requeueJobs()).toEqual({ matched: 2, requeued: 2, projects: { p: 2 } });
    expect((await service.jobStatus('p', first.index_job_id!)).status).toBe('cancelled');
    expect((await service.jobStatus('p', second.index_job_id!)).status).toBe('queued');
  });

  it('sizes the memory limit by the machine', () => {
    expect([8, 16, 24, 32, 64].map(gb => defaultWorkerSoftMemoryMb(gb * 1024 ** 3))).toEqual([2048, 2048, 3072, 4096, 4096]);
  });

  it('reports a build that is older than its source or was replaced', () => {
    const build = join(root, 'build'), src = join(root, 'src');
    mkdirSync(build); mkdirSync(src);
    writeFileSync(join(build, 'a.js'), '1'); writeFileSync(join(src, 'a.ts'), '1');
    utimesSync(join(build, 'a.js'), 1_000, 1_000); utimesSync(join(src, 'a.ts'), 2_000, 2_000);
    const status = buildStatus(build, 'other');
    expect(status).toMatchObject({ rebuild_needed: true, restart_needed: true, source_changed_at: new Date(2_000_000).toISOString() });
    utimesSync(join(src, 'a.ts'), 500, 500);
    expect(buildStatus(build, 'other').rebuild_needed).toBe(false);
  });
});
