// Test copy only: counts active documents whose active chunk set has no matching chunk rows, per project.
import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
const [mem] = await q(db, "SELECT project_id, document_id, active_chunk_set_id FROM project_document WHERE state = 'lexical_active'");
const [chunks] = await q(db, 'SELECT document_id, chunk_set_id, chunk_index, content_hash FROM chunk');
const by = new Map(); for (const c of chunks) { const l = by.get(c.document_id) ?? []; l.push(c); by.set(c.document_id, l); }
const out = {}, samples = [];
for (const m of mem) {
  const list = by.get(m.document_id) ?? [], strict = list.filter(c => c.chunk_set_id === m.active_chunk_set_id).length;
  const loose = list.filter(c => (c.chunk_set_id ?? null) === (m.active_chunk_set_id ?? null)).length;
  const k = !list.length ? 'no chunks' : strict ? 'ok' : loose ? 'ok only if null=undefined' : m.active_chunk_set_id == null ? 'membership has no set, chunks do' : list.every(c => c.chunk_set_id == null) ? 'membership has set, chunks have none' : 'sets differ';
  (out[m.project_id.slice(0, 30)] ??= {})[k] = (out[m.project_id.slice(0, 30)][k] ?? 0) + 1;
  if (!['ok', 'no chunks'].includes(k) && samples.filter(s => s.k === k).length < 2) samples.push({ k, doc: m.document_id, set: m.active_chunk_set_id, chunks: list.slice(0, 2).map(c => [c.chunk_set_id, c.chunk_index, c.content_hash?.slice(0, 8)]) });
}
console.log(JSON.stringify(out, null, 1)); console.log(JSON.stringify(samples, null, 0));
clearInterval(keepAlive); process.exit(0);
