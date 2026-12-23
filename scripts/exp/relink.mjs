// Test copies only: sets the missing current text version of active documents when it is certain
// (the version matches the document's content hash, or the document has exactly one version). Others are listed, not changed.
import { RecordId } from 'surrealdb';
import { keepAlive, openStore, q } from './db.mjs';
const root = process.argv[2], apply = process.argv[3] === 'apply';
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const db = await openStore(root);
const [mem] = await q(db, "SELECT id, project_id, document_id, active_chunk_set_id FROM project_document WHERE state = 'lexical_active'");
const [chunks] = await q(db, 'SELECT document_id, chunk_set_id FROM chunk GROUP BY document_id, chunk_set_id');
const [docs] = await q(db, 'SELECT record::id(id) AS id, content_hash FROM document');
const sets = new Map(); for (const c of chunks) { const l = sets.get(c.document_id) ?? []; if (c.chunk_set_id != null) l.push(c.chunk_set_id); sets.set(c.document_id, l); }
const hash = new Map(docs.map(d => [d.id, d.content_hash])), stats = {}, fixes = [], unsure = [];
for (const m of mem) {
  const l = sets.get(m.document_id) ?? [];
  if (!l.length || l.includes(m.active_chunk_set_id)) continue;
  const h = hash.get(m.document_id), pick = l.includes(h) ? h : l.length === 1 ? l[0] : undefined;
  const k = `${m.active_chunk_set_id == null ? 'missing' : 'dangling'}: ${l.includes(h) ? 'matches content hash' : l.length === 1 ? 'only version' : 'unsure'}`;
  stats[k] = (stats[k] ?? 0) + 1;
  if (pick) fixes.push({ id: m.id, set: pick }); else unsure.push(m.document_id);
}
console.log(JSON.stringify({ stats, fixes: fixes.length, unsure }));
if (apply) for (let i = 0; i < fixes.length; i += 100) {
  await q(db, 'FOR $f IN $fixes { UPDATE $f.id SET active_chunk_set_id = $f.set RETURN NONE; };', { fixes: fixes.slice(i, i + 100) });
}
if (apply) { const [after] = await q(db, "SELECT count() AS n FROM project_document WHERE state = 'lexical_active' AND active_chunk_set_id = NONE GROUP ALL"); console.log('active pages still without a version:', after[0]?.n ?? 0); }
await db.close(); clearInterval(keepAlive); process.exit(0);
