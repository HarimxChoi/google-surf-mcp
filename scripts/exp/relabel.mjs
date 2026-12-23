// Test copies only: moves vectors from the pre-fingerprint key to the current key of the same model and revision.
import { keepAlive, openStore, q } from './db.mjs';
const root = process.argv[2];
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const db = await openStore(root);
const OLD = 'Xenova/multilingual-e5-small@761b726dd34fb83930e26aab4e9ac3899aa1fa78';
const KEY = `${OLD}#e920c1bbc9ea53e27532c36c2074ce6fe1f2047753aa27fea051d6355e61c1c5`;
const count = async () => (await q(db, 'SELECT embedding_model, count() AS n FROM retrieval_vector GROUP BY embedding_model'))[0].map(r => [r.embedding_model.endsWith('c1c5') ? 'current' : 'old', r.n]);
console.log(JSON.stringify(await count()));
const [ids] = await q(db, 'SELECT VALUE id FROM retrieval_vector WHERE embedding_model = $o', { o: OLD });
const started = Date.now();
for (let i = 0; i < ids.length; i += 500) {
  await q(db, 'UPDATE $ids SET embedding_model = $k RETURN NONE', { ids: ids.slice(i, i + 500), k: KEY });
  if (i % 5000 === 0) console.log(i, Date.now() - started, 'ms');
}
console.log(JSON.stringify(await count()), Date.now() - started, 'ms');
await db.close(); clearInterval(keepAlive); process.exit(0);
