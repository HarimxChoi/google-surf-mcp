// Test copies only: what is still duplicated or unused in a store. usage: node stale.mjs <root>
import { ResearchStore } from '../../build/research/store.js';
const [root] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing the live store');
setInterval(() => {}, 1000);
const db = await new ResearchStore(root, undefined, Infinity, undefined, undefined, undefined, 3_600_000).open();
const q = async (text, v) => (await db.query(text, v).collect())[0];
const key = r => JSON.stringify(Object.keys(r).sort().map(k => [k, r[k]]));
const tables = Object.keys((await q('INFO FOR DB')).tables).sort(), counts = {};
for (const t of tables) counts[t] = (await q(`SELECT count() AS n FROM ${t} GROUP ALL`))[0]?.n ?? 0;
console.log('tables', JSON.stringify(counts));
const facts = await q('SELECT * OMIT id FROM assertion'), ev = new Map((await q('SELECT * OMIT id FROM evidence')).map(r => [r.evidence_id, r]));
const groups = new Map();
for (const f of facts) { const { assertion_id, evidence_ids, recorded_at, ...rest } = f, k = key(rest); groups.set(k, [...groups.get(k) ?? [], f]); }
const dup = [...groups.values()].filter(g => g.length > 1);
console.log('facts', facts.length, 'exact duplicates', dup.reduce((n, g) => n + g.length - 1, 0), 'by source/status', JSON.stringify(Object.groupBy ? Object.fromEntries(Object.entries(Object.groupBy(dup.flatMap(g => g.slice(1)), r => `${r.source}/${r.status}`)).map(([k, v]) => [k, v.length])) : {}));
const body = id => { const { evidence_id, created_at, recorded_at, ...r } = ev.get(id) ?? { missing: true }; return key(r); };
let same = 0; for (const g of dup) if (new Set(g.map(f => JSON.stringify(f.evidence_ids.map(body).sort()))).size === 1) same++;
console.log('groups', dup.length, 'with the same evidence apart from id and time', same);
const evg = new Map(); for (const r of ev.values()) { const k = body(r.evidence_id); evg.set(k, (evg.get(k) ?? 0) + 1); }
const used = new Set(facts.flatMap(f => f.evidence_ids));
console.log('evidence', ev.size, 'distinct', evg.size, 'used by facts', used.size, 'sample', JSON.stringify([...ev.values()][0]).slice(0, 400));
const refs = {}; const ids = new Set(facts.map(f => f.assertion_id)), dropped = new Set(dup.flatMap(g => g.sort((a, b) => a.recorded_at < b.recorded_at ? -1 : 1).slice(1).map(f => f.assertion_id)));
for (const t of tables.filter(t => !['assertion', 'source_body', 'source_blob', 'chunk', 'code_symbol', 'code_relation', 'code_card', 'retrieval_vector', 'graph_search_node'].includes(t) && counts[t])) {
  let any = 0, drop = 0; const list = await q(`SELECT VALUE id FROM ${t}`);
  for (let i = 0; i < list.length; i += 500) for (const r of await q('SELECT * FROM $ids', { ids: list.slice(i, i + 500) })) for (const m of new Set(JSON.stringify(r).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [])) { if (ids.has(m)) any++; if (dropped.has(m)) drop++; }
  if (any) refs[t] = { any, to_duplicates: drop };
}
console.log('references to facts', JSON.stringify(refs));
const jobs = await q('SELECT kind, status, schema_version, count() AS n FROM knowledge_job GROUP BY kind, status, schema_version');
const by = {}; for (const j of jobs) { const k = `${j.kind}/${j.status}/${j.schema_version.replace(/[0-9a-f]{8,}.*/, '*').slice(0, 40)}`; by[k] = (by[k] ?? 0) + j.n; } console.log('jobs', JSON.stringify(by));
const proj = await q('SELECT project_id, active_source_snapshot_id, active_code_snapshot_id, function_cards_snapshot_id, active_graph_projection_id, graph_dirty_at, active_graph_dirty_at FROM project');
console.log('projects', proj.length, 'with code', proj.filter(p => p.active_code_snapshot_id).length, 'with function texts', proj.filter(p => p.function_cards_snapshot_id).length, 'graph out of date', proj.filter(p => p.graph_dirty_at && p.graph_dirty_at !== p.active_graph_dirty_at).length);
console.log('vectors', JSON.stringify(await q('SELECT source_family, embedding_model, count() AS n FROM retrieval_vector GROUP BY source_family, embedding_model')));
console.log('graphs', JSON.stringify(await q('SELECT status, count() AS n FROM graph_projection GROUP BY status')));
process.exit(0);
