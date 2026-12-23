import { keepAlive, openStore, q, WQ } from './db.mjs';
const db = await openStore(process.argv[2]);
for (const t of ['document', 'source_body', 'content_blob', 'artifact_manifest', 'graph_projection', 'embedding_cache', 'document_source_map', 'search_event', 'knowledge_write_receipt', 'retrieval_item', 'chunk']) {
  const [rows] = await q(db, 'SELECT * FROM type::table($t) LIMIT 1', { t });
  const r = rows[0];
  console.log(t, r ? JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === 'id' ? String(v) : (typeof v === 'string' ? v.slice(0, 50) : (Array.isArray(v) ? `[${v.length}]` : typeof v))]))).slice(0, 400) : 'EMPTY');
}
const [p] = await q(db, 'SELECT project_id, active_graph_projection_id FROM project WHERE project_id IN $p', { p: WQ });
console.log(JSON.stringify(p));
await db.close();
clearInterval(keepAlive);
