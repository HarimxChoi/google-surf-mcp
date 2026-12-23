import { openStore, q, keepAlive } from './db.mjs';
const db = await openStore(process.argv[2]);
const id = process.argv[3];
const [revs] = await q(db, 'SELECT revision_id, kind, body_blob_id, revision FROM catalog_revision WHERE asset_id = $a ORDER BY revision DESC LIMIT 2', { a: id });
console.log('revisions', JSON.stringify(revs));
const b = revs[0]?.body_blob_id;
if (b) {
  const [blob] = await q(db, 'SELECT type::of(text) AS t, string::len(text ?? "") AS n, byte_count, chunk_count FROM content_blob WHERE blob_id = $b', { b });
  const [ch] = await q(db, 'SELECT count() AS n FROM content_blob_chunk WHERE blob_id = $b GROUP ALL', { b });
  console.log('blob', JSON.stringify(blob), 'chunks', JSON.stringify(ch));
}
clearInterval(keepAlive); process.exit(0);
