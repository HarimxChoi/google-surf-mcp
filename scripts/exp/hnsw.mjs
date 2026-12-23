// Redefines the retrieval vector HNSW index with another element type and times the build.
// usage: node hnsw.mjs <store-root> <F32|F16>
import { keepAlive, openStore, q } from './db.mjs';

const [root, type] = process.argv.slice(2);
const db = await openStore(root);
const started = Date.now();
await q(db, 'REMOVE INDEX IF EXISTS retrieval_vector_embedding ON TABLE retrieval_vector');
await q(db, `DEFINE INDEX retrieval_vector_embedding ON TABLE retrieval_vector FIELDS embedding HNSW DIMENSION 384 TYPE ${type} DIST COSINE CONCURRENTLY`);
for (;;) {
  const [info] = await q(db, 'INFO FOR INDEX retrieval_vector_embedding ON retrieval_vector');
  if ((info?.building?.status ?? 'ready') === 'ready') break;
  await new Promise(r => setTimeout(r, 2000));
}
console.error(`hnsw ${type} ${Date.now() - started} ms`);
await q(db, 'ALTER SYSTEM COMPACT');
await db.close();
clearInterval(keepAlive);
