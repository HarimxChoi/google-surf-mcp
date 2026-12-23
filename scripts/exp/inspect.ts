#!/usr/bin/env node
// Test copies only: prints fused top 10 (pre- and post-rerank) with lane families, kind and title for chosen questions.
// usage: node inspect.js --root <test-store> --queries <file> --qids q001,t008 [--env '{"SURF_EXP_X":"1"}']
import { readFile } from 'node:fs/promises';
import { ResearchService } from '../../src/research/service.js';
import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../src/research/dense.js';

function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`missing --${name}`);
}
const root = arg('root');
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
Object.assign(process.env, JSON.parse(arg('env', '{}')));
const qids = new Set(arg('qids').split(','));
const cases = (await readFile(arg('queries'), 'utf8')).split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  .filter((c: { qid: string }) => qids.has(c.qid));
const service = new ResearchService({ enabled: true, root, vectorThreads: 2,
    vectorModel: process.env.SURF_EXP_VECTOR_MODEL === 'off' ? undefined : DEFAULT_RESEARCH_VECTOR_MODEL });
await service.listProjects();
const laneMs: Record<string, number> = {};
if (process.env.INSPECT_SQL) {
  const db = await (service as unknown as { store: { open(): Promise<Record<string, unknown>> } }).store.open();
  const query = (db.query as (...a: unknown[]) => { collect: (...a: unknown[]) => Promise<unknown> }).bind(db);
  db.query = (...a: unknown[]) => {
    const pending = query(...a), collect = pending.collect.bind(pending), started = Date.now();
    pending.collect = async (...b: unknown[]) => { const out = await collect(...b); const ms = Date.now() - started;
      if (ms > 300) console.log(`   SQL +${started % 1000000} ${ms}ms ${String(a[0]).replace(/\s+/g, ' ').slice(0, 170)}`); return out; };
    return pending;
  };
}
const storeObj = (service as unknown as { store: Record<string, unknown> }).store;
for (const name of ['searchProjectExact', 'searchProjectVector', 'searchProjectBm25', 'searchSourceRanks', 'searchGraphSeeds', 'loadGraphArtifact', 'readGraphPayload', 'hydrateRetrieval', 'searchProjectSources', 'getProject', 'open']) {
  const fn = storeObj[name] as (...a: unknown[]) => Promise<unknown>;
  storeObj[name] = async function (this: unknown, ...a: unknown[]) { const t = Date.now(); try { return await fn.apply(this, a); } finally { laneMs[name] = (laneMs[name] ?? 0) + Date.now() - t; } };
}
for (const c of cases) {
  const gold = new Set<string>(c.gold);
  const started = Date.now();
  for (const k of Object.keys(laneMs)) delete laneMs[k];
  const lanes = process.env.INSPECT_LANES ? { retrieval_lanes: process.env.INSPECT_LANES.split(',') } : undefined;
  const r = await service.searchBatch(c.project_id, c.query, [], 10, [], undefined, lanes as never, true, true);
  const show = (label: string, hits: Array<Record<string, unknown>>) => {
    console.log(`  ${label}`);
    hits.slice(0, 10).forEach((h, i) => console.log(`   ${i + 1}${gold.has(String(h.document_id)) || gold.has(String(h.url)) ? '*' : ' '} ${String(h.document_id).slice(0, 14)} [${(h.retrieval_families as string[] ?? [h.retrieval_family]).join(',')}] ${String(h.kind ?? h.role ?? '')} ${String(h.title ?? '').slice(0, 70)}`));
  };
  console.log(`## ${c.qid} ${c.query.slice(0, 90)}  counts=${JSON.stringify(r.candidate_counts)} queries=${r.queries.length} timings=${JSON.stringify((r as unknown as {timings: unknown}).timings)} ms=${Date.now() - started} lanes=${JSON.stringify(laneMs)}`);
  show('pre-rerank', (r as unknown as { pre_rerank_results: Array<Record<string, unknown>> }).pre_rerank_results ?? []);
  show('final', r.results as unknown as Array<Record<string, unknown>>);
}
await service.close();
process.exit(0);
