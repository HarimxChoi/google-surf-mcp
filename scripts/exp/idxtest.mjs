// Times FULLTEXT and plain index builds on a fresh store, concurrent or not.
// usage: node idxtest.mjs <path> <rows> <concurrent 0|1>
import { keepAlive } from './db.mjs';

const [path, rowsArg, conc] = process.argv.slice(2);
const { Surreal, Table } = await import('surrealdb');
const { createNodeEngines } = await import('@surrealdb/node');
const db = new Surreal({ engines: createNodeEngines() });
await db.connect(`rocksdb:${path}`, { namespace: 'a', database: 'b' });
const words = 'quantization kernel benchmark latency throughput memory cache tensor gradient packed group scale outlier activation weight layer'.split(' ');
const n = Number(rowsArg);
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
for (let i = 0; i < n; i += 500) {
  const batch = [];
  for (let j = i; j < Math.min(n, i + 500); j++) {
    batch.push({ project_id: `p${j % 5}`, kind: `k${j % 17}`, text: Array.from({ length: 150 }, () => words[Math.floor(rnd() * words.length)] + Math.floor(rnd() * 300)).join(' ') });
  }
  await db.insert(new Table('t'), batch);
}
await db.query('DEFINE ANALYZER IF NOT EXISTS a1 TOKENIZERS blank, class FILTERS lowercase').collect();
const c = conc === '1' ? ' CONCURRENTLY' : '';
for (const stmt of [
  `DEFINE INDEX i_plain ON TABLE t FIELDS project_id, kind${c}`,
  `DEFINE INDEX i_ft ON TABLE t FIELDS text FULLTEXT ANALYZER a1 BM25${c}`,
]) {
  const started = Date.now();
  await db.query(stmt).collect();
  const name = stmt.split(' ')[2];
  if (c) {
    for (;;) {
      const [[info]] = await db.query(`INFO FOR INDEX ${name} ON t`).collect().then(r => [r]);
      const status = info?.building?.status ?? 'ready';
      if (status === 'ready') break;
      await new Promise(r => setTimeout(r, 200));
    }
  }
  console.log(`${name} rows=${n} concurrent=${conc} batch=${process.env.SURREAL_INDEXING_BATCH_SIZE ?? 'default'} ${Date.now() - started} ms`);
}
await db.close();
clearInterval(keepAlive);
