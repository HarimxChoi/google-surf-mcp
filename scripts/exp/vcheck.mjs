import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
const [[row]] = await q(db, 'SELECT embedding, project_id FROM retrieval_vector LIMIT 1');
let t = Date.now();
const [hits] = await q(db, 'SELECT id, vector::distance::knn() AS d FROM retrieval_vector WHERE embedding <|10,64|> $v ORDER BY d', { v: row.embedding });
console.log('knn hits', hits.length, 'first d', hits[0]?.d, Date.now() - t, 'ms');
const [info] = await q(db, 'INFO FOR INDEX retrieval_vector_embedding ON retrieval_vector');
console.log(JSON.stringify(info).slice(0, 300));
await db.close(); clearInterval(keepAlive);
