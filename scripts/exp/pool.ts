#!/usr/bin/env node
// Test copies only: saves the ranked candidates of every lane per question, so fusion rules can be tested offline.
// Adds partial keyword matching: one fast lookup per content word, BM25 scores summed here (equals OR scoring).
// usage: node pool.js --root <test-store> --queries <file> --out <file.jsonl> [--top 100]
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { RecordId } from 'surrealdb';
import { ResearchService } from '../../src/research/service.js';
import { DEFAULT_RESEARCH_VECTOR_MODEL, embeddingIndexKey, type EmbeddingProvider } from '../../src/research/dense.js';
import { normalizeEntityName } from '../../src/research/entities.js';

function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`missing --${name}`);
}
type Row = Record<string, unknown>;
type Db = { query(text: string, vars?: Record<string, unknown>): { collect(): Promise<unknown[]> } };
const STOP = new Set('a an and are as at be but by can do does for from had has have how if in into is it its me my no not of on or our over so such that the their them then there these they this to use used using via vs was we were what when where which who why will with without you your about after all also any before between both each more most new only other out per same some than through under up while'.split(' '));

const root = arg('root'), out = arg('out'), top = Number(arg('top', '100'));
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const cases = (await readFile(arg('queries'), 'utf8')).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as { qid: string; project_id: string; query: string });
const service = new ResearchService({ enabled: true, root, vectorThreads: 4, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL });
await service.listProjects();
const internals = service as unknown as { store: Record<string, (...args: unknown[]) => Promise<never>>; embeddings: EmbeddingProvider };
const store = internals.store, model = embeddingIndexKey(internals.embeddings)!;
const db = await store.open() as unknown as Db;
const rowsOf = async (sql: string, vars: Record<string, unknown>) => (await db.query(sql, vars).collect())[0] as Row[];
const slim = (hits: Row[]) => hits.slice(0, top).map(h => ({ id: h.document_id, rid: h.record_id, rev: h.revision_id, url: h.url, title: String(h.title ?? '').slice(0, 160),
  kind: h.kind, fam: h.source_family, score: Number(Number(h.score).toFixed(5)), rf: h.retrieval_families ?? h.retrieval_family }));

console.error(JSON.stringify({ current: model, stored: await rowsOf('SELECT project_id, embedding_model, count() AS n FROM retrieval_vector GROUP BY project_id, embedding_model', {}) }));
const contexts = new Map<string, { sets: Map<string, unknown>; docs: Map<string, Row>; nodes: Map<string, Row>; projection: string }>();
async function context(projectId: string) {
  const known = contexts.get(projectId);
  if (known) return known;
  const members = await rowsOf(`SELECT document_id, active_chunk_set_id FROM project_document WHERE project_id = $p AND state = 'lexical_active'`, { p: projectId });
  const [project] = await rowsOf('SELECT active_graph_projection_id FROM project WHERE project_id = $p', { p: projectId });
  const projection = String(project?.active_graph_projection_id ?? '');
  const artifact = projection ? await store.loadGraphArtifact(projection) as unknown as { projection: { nodes: Row[] } } : undefined;
  const value = { sets: new Map(members.map(r => [String(r.document_id), r.active_chunk_set_id])), docs: new Map<string, Row>(),
    nodes: new Map((artifact?.projection.nodes ?? []).map(n => [String(n.node_id), n])), projection };
  contexts.clear(); contexts.set(projectId, value);
  return value;
}
async function limited<T, R>(items: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []; let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (next < items.length) { const i = next++; results[i] = await run(items[i]); } }));
  return results;
}
// Sums per-word BM25 scores; words are looked up one by one because a single OR query takes minutes.
async function anyMatch(table: string, fields: string, where: string, vars: Record<string, unknown>, words: string[], key: (r: Row) => string | undefined) {
  const total = new Map<string, { row: Row; score: number; hit: number }>();
  const counts: Record<string, number> = {};
  const found = await limited(words, 4, word => rowsOf(`SELECT ${fields}, search::score(0) AS score FROM ${table} WHERE ${where} text @0@ $word`, { ...vars, word }));
  for (const [index, word] of words.entries()) {
    const rows = found[index];
    counts[word] = rows.length;
    for (const row of rows) {
      const k = key(row);
      if (!k) continue;
      const prior = total.get(k);
      if (prior) { prior.score += Number(row.score); prior.hit++; } else total.set(k, { row, score: Number(row.score), hit: 1 });
    }
  }
  return { counts, ranked: [...total.entries()].sort((a, b) => b[1].score - a[1].score || (a[0] < b[0] ? -1 : 1)) };
}

// Resumes after an interruption: finished questions stay in the file.
const done = new Set((await readFile(out, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line).qid as string));
if (!done.size) await writeFile(out, '');
for (const item of cases.filter(c => !done.has(c.qid)).sort((a, b) => a.project_id < b.project_id ? -1 : a.project_id > b.project_id ? 1 : 0)) {
  const started = Date.now(), ctx = await context(item.project_id), ms: Record<string, number> = {};
  const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => { const t = Date.now(); try { return await run(); } finally { ms[name] = Date.now() - t; } };
  const words = [...new Set((item.query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? []).map(w => w.replace(/[._-]+$/, '')))]
    .filter(w => w.length > 1 && !STOP.has(w)).slice(0, 16);
  const vector = await internals.embeddings.embedQuery(item.query);
  const exact = await timed('exact', () => store.searchProjectExact(item.project_id, normalizeEntityName(item.query), 20)) as Row[];
  const bm25 = await timed('bm25', () => store.searchProjectBm25(item.project_id, item.query, 20)) as Row[];
  const vec = await timed('vector', () => store.searchProjectVector(item.project_id, model, vector, 100).catch((error: unknown) => {
    if (!String(error).includes('fingerprint mismatch')) throw error;
    console.error(`${item.qid} vector lane unavailable: fingerprint mismatch`);
    return [] as never;
  })) as Row[];
  const chunks = await timed('chunk_any', () => anyMatch('chunk', 'document_id, chunk_index, chunk_set_id, title, url', '', {}, words,
    r => ctx.sets.has(String(r.document_id)) && ctx.sets.get(String(r.document_id)) === r.chunk_set_id ? `${r.document_id}\0${r.chunk_index}` : undefined));
  const docs = new Map<string, Row>();
  for (const [, v] of chunks.ranked) { const id = String(v.row.document_id); if (!docs.has(id)) docs.set(id, { document_id: id, url: v.row.url, title: v.row.title, score: v.score, hit: v.hit }); if (docs.size >= top) break; }
  // Records are judged by their record id, so attach it as the service does.
  for (const meta of await rowsOf('SELECT record::id(id) AS id, kind, catalog_asset_id, catalog_revision_id FROM $ids', { ids: [...docs.keys()].map(id => new RecordId('document', id)) })) {
    Object.assign(docs.get(String(meta.id)) ?? {}, { kind: meta.kind, record_id: meta.catalog_asset_id ?? meta.id, revision_id: meta.catalog_revision_id });
  }
  const sources = await timed('source_any', () => anyMatch('source_body', 'content_hash', '', {}, words, r => String(r.content_hash)));
  const hashes = sources.ranked.slice(0, top * 6).map(([hash]) => hash);
  const entries = ((await db.query(`RETURN $h.map(|$x| (SELECT entry_id, root, path, content_hash, project_id, active, searchable FROM project_source_entry WHERE content_hash = $x))`, { h: hashes }).collect())[0] as Row[][])
    .map(group => group.filter(e => e.project_id === item.project_id && e.active === true && e.searchable === true).sort((a, b) => String(a.path) < String(b.path) ? -1 : 1)[0]);
  const code = sources.ranked.slice(0, top * 6).flatMap(([hash, v], i) => entries[i] ? [{ document_id: `source-${hash.slice(0, 24)}`, record_id: entries[i].entry_id, url: '', title: `${entries[i].root}/${entries[i].path}`, source_family: 'code', score: v.score, hit: v.hit }] : []).slice(0, top);
  const nodes = await timed('graph_any', () => anyMatch('graph_search_node', 'node_id, kind', 'project_id = $p AND', { p: item.project_id }, words, r => String(r.node_id)));
  const graphAny = nodes.ranked.slice(0, top * 3).flatMap(([id, v]) => { const n = ctx.nodes.get(id); return n ? [{ document_id: n.source_id ?? id, record_id: n.record_id, revision_id: n.revision_id, url: n.url, title: n.label, kind: n.kind, score: v.score, hit: v.hit }] : []; });
  const graph = await timed('graph', () => service.searchBatch(item.project_id, item.query, [], 20, [], undefined, { retrieval_lanes: ['graph'] } as never, false, false)) as unknown as { results: Row[] };
  await appendFile(out, JSON.stringify({ qid: item.qid, words, counts: chunks.counts, ms, total_ms: Date.now() - started,
    lanes: { exact: slim(exact), bm25: slim(bm25), vector: slim(vec), chunk_any: slim([...docs.values()]), source_any: slim(code), graph_any: slim(graphAny), graph: slim(graph.results) } }) + '\n');
}
await service.close();
process.exit(0);
