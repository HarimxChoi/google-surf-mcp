import { RecordId } from 'surrealdb';
import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
const [rows] = await q(db, "SELECT id, document_id FROM chunk WHERE text @0@ 'quantization' LIMIT 3");
const ids = rows.map(r => r.id), fresh = ids.map(i => new RecordId('chunk', i.id));
console.log(ids[0]?.constructor?.name, JSON.stringify(ids[0]?.id).slice(0, 200));
const F = 'document_id, chunk_index, title, url, content_hash';
for (const [name, sql, p] of [['as is', `SELECT ${F} FROM $ids`, ids], ['fresh', `SELECT ${F} FROM $ids`, fresh], ['with where', `SELECT ${F} FROM $ids WHERE id != NONE`, ids],
  ['no title', 'SELECT document_id, chunk_index FROM $ids', ids], ['other name', `SELECT ${F} FROM $chunk_records`, ids]]) {
  try { const [r] = await q(db, sql, { ids: p, chunk_records: p }); console.log(name, 'ok', r.length); } catch (e) { console.log(name, 'FAILED', e.message); }
}
await db.close(); clearInterval(keepAlive); process.exit(0);
