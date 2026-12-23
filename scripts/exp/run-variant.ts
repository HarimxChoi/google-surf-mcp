#!/usr/bin/env node
// Runs one storage/dedup variant: optional graph republish, then the frozen query set; writes bytes and ranks.
import { appendFile, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalSearchHit } from '../../src/research/contracts.js';
import { ResearchService } from '../../src/research/service.js';
import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../src/research/dense.js';
import { identityKey } from '../../src/research/identity.js';

interface Db { query(text: string): { collect(): Promise<unknown[]> } }

interface QueryCase {
  qid: string;
  project_id: string;
  stratum: string;
  query: string;
  gold: string[];
  variants?: string[];
}

function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`missing --${name}`);
}

export function urlKey(value: string): string {
  return value.trim().toLowerCase().replace(/^http:\/\//, 'https://').replace(/^https:\/\/www\./, 'https://')
    .replace(/#.*$/, '').replace(/\/+$/, '');
}

function hitKeys(hit: LocalSearchHit): string[] {
  return [hit.document_id, hit.record_id, hit.revision_id, hit.url ? urlKey(hit.url) : undefined, identityKey(hit.url)]
    .filter((value): value is string => Boolean(value));
}

async function storeBytes(root: string): Promise<Record<string, number>> {
  const dir = join(root, 'surreal', 'rocksdb');
  const totals: Record<string, number> = { sst: 0, blob: 0, log: 0, other: 0, total: 0 };
  for (const name of await readdir(dir)) {
    const size = (await stat(join(dir, name))).size;
    const kind = name.endsWith('.sst') ? 'sst' : name.endsWith('.blob') ? 'blob' : name.endsWith('.log') ? 'log' : 'other';
    totals[kind] += size;
    totals.total += size;
  }
  return totals;
}

async function main(): Promise<void> {
  const root = arg('root');
  const out = arg('out');
  const publishes = Number(arg('publish', '0'));
  const lanes = arg('lanes', 'fused,graph').split(',').filter(Boolean);
  const projects = arg('projects', '').split(',').filter(Boolean);
  const cases = (await readFile(arg('queries'), 'utf8')).split(/\r?\n/).filter(Boolean)
    .map(line => JSON.parse(line) as QueryCase);
  const variant = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('SURF_EXP_')
    || key === 'SURREAL_ROCKSDB_BLOB_COMPRESSION_TYPE'));
  const bytesBefore = await storeBytes(root);
  const service = new ResearchService({ enabled: true, root, vectorThreads: 2, openTimeoutMs: 120_000,
    vectorModel: process.env.SURF_EXP_VECTOR_MODEL === 'off' ? undefined : DEFAULT_RESEARCH_VECTOR_MODEL });
  const publishLog: unknown[] = [];
  try {
    const openStarted = performance.now();
    await service.listProjects();
    const openMs = Math.round(performance.now() - openStarted);
    console.error(`opened in ${openMs} ms`);
    // Jobs left queued in a copied store would run first; stop them as the daemon's drain does, and measure search alone.
    if (arg('drain', '0') === '1') { const drained = await service.requestDrain(); const at = performance.now(); await service.waitForIdle();
      console.error(`drained ${JSON.stringify(drained)} in ${Math.round(performance.now() - at)} ms`); }
    for (const projectId of projects) {
      for (let round = 0; round < publishes; round++) {
        const started = performance.now();
        const result = await service.materializeGraph([projectId]);
        const store = (service as unknown as { store: { lastSearchRowWrites?: unknown } }).store;
        publishLog.push({
          project_id: projectId, round, projection_id: result.projection.projection_id,
          nodes: result.projection.nodes.length, edges: result.projection.edges.length,
          similar_edges: result.projection.edges.filter(edge => edge.type === 'SIMILAR_TO').length,
          same_as_edges: result.projection.edges.filter(edge => edge.type === 'SAME_AS').length,
          search_row_writes: store.lastSearchRowWrites, ms: Math.round(performance.now() - started),
        });
        console.error(JSON.stringify(publishLog.at(-1)));
      }
    }
    await service.waitForIdle();
    const db = await (service as unknown as { store: { open(): Promise<Db> } }).store.open();
    const sql = async (text: string): Promise<unknown[]> => await db.query(text).collect();
    const graphRows = async () => (await sql('SELECT count() AS rows, math::sum(string::len(text)) AS chars FROM graph_search_node GROUP ALL'))[0];
    let rebuildFirstMs: number | undefined;
    if (arg('rebuild-first', '0') === '1') {
      const started = performance.now();
      await sql('REBUILD INDEX graph_search_text ON TABLE graph_search_node');
      rebuildFirstMs = Math.round(performance.now() - started);
      console.error(`rebuild-first ${rebuildFirstMs} ms`);
    }
    const rowsBefore = await graphRows();
    const rows = await score(service, cases, lanes, `${out}.rows.jsonl`);
    // Query-time settings scored on the same open store: --configs file with [{label, env}].
    const configs: Record<string, unknown[]> = {};
    for (const config of JSON.parse(arg('configs', '[]').startsWith('[') ? arg('configs', '[]')
      : await readFile(arg('configs'), 'utf8')) as Array<{ label: string; env: Record<string, string> }>) {
      const saved = Object.fromEntries(Object.keys(config.env).map(key => [key, process.env[key]]));
      Object.assign(process.env, config.env);
      console.error(`config ${config.label} ${JSON.stringify(config.env)}`);
      configs[config.label] = await score(service, cases, lanes, `${out}.${config.label}.rows.jsonl`);
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    let rebuilt: unknown;
    if (arg('rebuild', '0') === '1') {
      const started = performance.now();
      await sql('REBUILD INDEX graph_search_text ON TABLE graph_search_node');
      const ms = Math.round(performance.now() - started);
      console.error(`rebuild ${ms} ms`);
      rebuilt = { ms, results: await score(service, cases, lanes, `${out}.rebuilt.rows.jsonl`) };
    }
    let compactMs: number | undefined;
    if (arg('compact', '1') === '1') {
      const started = performance.now();
      await sql('ALTER SYSTEM COMPACT');
      compactMs = Math.round(performance.now() - started);
    }
    await writeFile(`${out}.partial`, JSON.stringify({ variant, root, open_ms: openMs, graph_rows: rowsBefore,
      compact_ms: compactMs, publishes: publishLog, results: rows, configs, rebuilt }, null, 1));
    console.error('closing');
    await service.close();
    const bytesAfter = await storeBytes(root);
    const graphs = await graphBytes(root);
    await writeFile(out, JSON.stringify({ variant, root, open_ms: openMs, bytes_before: bytesBefore, bytes_after: bytesAfter,
      graph_files: graphs, graph_rows: rowsBefore, rebuild_first_ms: rebuildFirstMs, compact_ms: compactMs, publishes: publishLog, results: rows, configs, rebuilt }, null, 1));
  } catch (error) {
    console.error('first error:', error); // closing the store can raise a second one that hides it
    throw error;
  } finally {
    await service.close().catch(() => {});
  }
}

async function score(service: ResearchService, cases: QueryCase[], lanes: string[], rowsPath: string): Promise<unknown[]> {
    const rows: unknown[] = [];
    const concurrency = Math.max(1, Number(arg('concurrency', '1')));
    let next = 0;
    const worker = async () => { for (;;) { const index = next++; if (index >= cases.length) return; const item = cases[index];
      const gold = new Set(item.gold.flatMap(value => value.startsWith('http') ? [urlKey(value), identityKey(value) ?? value] : [value]));
      const ranks: Record<string, number> = {};
      const top: Record<string, string[]> = {};
      const ms: Record<string, number> = {};
      for (const lane of lanes) {
        const started = performance.now();
        const result = await service.searchBatch(item.project_id, item.query, item.variants ?? [], 10, [], undefined,
          lane === 'graph' ? { retrieval_lanes: ['graph'] } : lane === 'split'
            ? { source_families: ['code', 'file'].includes(item.stratum) ? ['code'] : ['document', 'graph'] } : undefined, lane !== 'graph');
        ms[lane] = Math.round(performance.now() - started);
        const hits = result.results.slice(0, 10);
        const position = hits.findIndex(hit => hitKeys(hit).some(key => gold.has(key)));
        ranks[lane] = position < 0 ? 0 : position + 1;
        top[lane] = hits.map(hit => hit.document_id);
      }
      rows.push({ qid: item.qid, stratum: item.stratum, project_id: item.project_id, ranks, ms, top });
      await appendFile(rowsPath, `${JSON.stringify(rows.at(-1))}\n`);
      if (index % 25 === 0) console.error(`query ${index + 1}/${cases.length}`);
    } };
    await Promise.all(Array.from({ length: concurrency }, worker));
    return rows;
}

async function graphBytes(root: string): Promise<{ files: number; bytes: number }> {
  const dir = join(root, 'graphs');
  let files = 0;
  let bytes = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    files++;
    bytes += (await stat(join(dir, name))).size;
  }
  return { files, bytes };
}

await main();
