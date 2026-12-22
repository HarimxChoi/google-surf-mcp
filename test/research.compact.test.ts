import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { isCompacted, writeCompactMarker } from '../src/research/compactMarker.js';
import { JobSourceArchive, readJobSourceArchive } from '../src/research/jobSourceArchive.js';
import { compactStore } from '../src/research/storeCompact.js';

const roots: string[] = [];
async function tempRoot(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `surf-compact-${name}-`));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

// Uses build/, like the broker tests: run the build first.
const run = promisify(execFile);
async function phase(name: string, ...args: string[]): Promise<any> {
  const { stdout } = await run(process.execPath, [resolve('test/fixtures/compact-phase.mjs'), name, ...args], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  return JSON.parse(stdout);
}

describe('compact', () => {
  it('repairs search, removes obsolete rows and keeps every record', async () => {
    const root = await tempRoot('store');
    const { sources, pageId, repeated } = await phase('seed', root);
    const before = await phase('check', root);
    expect(before).toMatchObject({ compacted: false, keyword: [], old_graph_rows: 40, record: [], record_jobs: ['failed'], indexes: 4, evidence: ['body', 'title', 'title'] });
    expect(before.heights).toHaveLength(4);
    expect(before.vector).toContain('fingerprint mismatch');

    const report = await phase('compact', root);
    expect(report.steps).toMatchObject({
      documents: { relinked: 1, unresolved: 0 }, vectors: { relabeled: 3 },
      copy: { code_symbol: 1, code_relation: 0, document: 4, graph_search_node: 0, embedding_cache: 0 }, facts: { facts_merged: 2, evidence_merged: 1 },
      update: { records: 1, graphs: 1, jobs: { finished: 0, removed: 1 }, failures: [] }, jobs: { archived_jobs: 1 },
    });
    expect(isCompacted(root)).toBe(true);
    // The old store is kept as it was, and nothing of the work directory is left.
    expect((await readdir(join(report.old_store, 'surreal', 'rocksdb'))).length).toBeGreaterThan(0);
    expect((await readdir(join(report.old_store, 'graphs'))).length).toBeGreaterThan(0);
    expect(existsSync(join(report.old_store, 'surreal', 'compact.json'))).toBe(false);
    expect(existsSync(join(root, 'compact-new'))).toBe(false);

    const after = await phase('check', root);
    expect(after).toMatchObject({ compacted: true, keyword: [pageId], degraded: [], old_graph_rows: 0 });
    // One fact with the evidence of all three is left; the record can be found, and its failed job and the old indexes are gone.
    expect(after.heights.map((row: any) => [row.value, row.evidence_ids.length])).toEqual([[40, 2], [41, 0]]);
    expect(after.heights[0]).toMatchObject({ assertion_id: repeated[0], recorded_at: before.heights.find((row: any) => row.assertion_id === repeated[0]).recorded_at });
    expect(after).toMatchObject({ evidence: ['body', 'title'], record: ['pruning calendar'], record_jobs: [], indexes: 0 });
    expect(after.fast[0]).toBe('pruning calendar');
    expect((await readdir(join(root, 'archive'))).filter(name => name.startsWith('merged-facts-'))).toHaveLength(1);
    // The graph is the same, except for the merged rows, the record, and that the reconnected page has its text back.
    const page = after.graph.nodes.find((node: any) => node.label === 'cedar report');
    expect(page.text).toContain('extended context');
    delete page.text;
    const ids = new Set(after.graph.nodes.map((node: any) => node.node_id));
    expect(before.graph.nodes.filter((node: any) => !ids.has(node.node_id)).map((node: any) => node.kind).sort()).toEqual(['assertion', 'assertion', 'evidence']);
    const known = new Set(before.graph.nodes.map((node: any) => node.node_id));
    expect(after.graph.nodes.filter((node: any) => known.has(node.node_id))).toEqual(before.graph.nodes.filter((node: any) => ids.has(node.node_id)));
    expect(after.vector[0]).toContain('birch');
    // "unrelated" occurs nowhere; the page is still found by its other words.
    expect(after.partial[0]).toContain('maple');
    expect(after.status.affected_source_count).toBe(300);
    expect(after.status).not.toHaveProperty('affected_sources_archive');
    expect(after.page).toEqual({ job_id: 'long-job', source_ids: sources.slice(240, 300), total: 300 });
    expect(after.requeued.affected_source_ids).toEqual(sources);
    expect(after.requeued).not.toHaveProperty('affected_sources_archive');

    // A second run finds nothing left to repair, apart from the job that the check above queued again.
    expect((await phase('compact', root)).steps).toMatchObject({ documents: { relinked: 0 }, vectors: { relabeled: 0 },
      jobs: { archived_jobs: 0 }, facts: { facts_merged: 0, evidence_merged: 0 }, update: { jobs: { finished: 0, removed: 1 }, failures: [] } });

    // Fast search can be switched off again.
    const database = await phase('check-database', root);
    expect(database.keyword).toEqual(['pruning calendar']);
    expect(database.search[0]).toContain('maple');
  }, 120_000);

  it('leaves vectors of another encoder alone', async () => {
    const root = await tempRoot('encoder');
    await phase('seed', root);
    expect((await phase('compact-other-encoder', root)).steps.vectors).toMatchObject({ relabeled: 0, checked: 3 });
  }, 120_000);

  it('refuses a store that is in use, or a missing store', async () => {
    const root = await tempRoot('refuse');
    await expect(compactStore({ enabled: true, root }, { stageCommand: [] })).rejects.toThrow('no store found');
    await mkdir(resolve(root, 'surreal', 'rocksdb'), { recursive: true });
    await writeFile(resolve(root, 'surreal', 'rocksdb', 'CURRENT'), 'x');
    await mkdir(resolve(root, 'broker', 'owner'), { recursive: true });
    await writeFile(resolve(root, 'broker', 'owner', 'owner.json'), JSON.stringify({ owner_id: 'x', pid: process.pid, started_at: '' }));
    await expect(compactStore({ enabled: true, root }, { stageCommand: [] })).rejects.toThrow('daemon drain');
    expect(isCompacted(root)).toBe(false);
  });

  it('leaves the store as it was when the work stops halfway, and runs again afterwards', async () => {
    const root = await tempRoot('stopped');
    await phase('seed', root);
    await writeFile(resolve(root, 'graphs', 'keep.txt'), 'x');
    await expect(compactStore({ enabled: true, root }, { stageCommand: ['-e', 'process.exit(3)'] })).rejects.toThrow('exit 3');
    expect(isCompacted(root)).toBe(false);
    expect((await phase('check', root)).old_graph_rows).toBe(40);
    await phase('compact', root);
    expect(isCompacted(root)).toBe(true);
    expect(existsSync(resolve(root, 'graphs', 'keep.txt'))).toBe(true);
  }, 120_000);

  it('keeps list order and repeats in the job archive', async () => {
    const root = await tempRoot('archive'), archive = new JobSourceArchive();
    const lists = { a: ['x', 'y', 'z', 'x'], b: ['z', 'y', 'w'], c: [] };
    for (const [id, list] of Object.entries(lists)) archive.add(id, list);
    await archive.write(root, 'jobs.gz');
    const read = await readJobSourceArchive(root, 'jobs.gz');
    for (const [id, list] of Object.entries(lists)) expect(read(id)).toEqual(list);
    expect(read('missing')).toBeUndefined();
  });

  it('reads the marker written next to the database', async () => {
    const root = await tempRoot('marker');
    expect(isCompacted(root)).toBe(false);
    writeCompactMarker(root);
    expect(isCompacted(root)).toBe(true);
  });
});
