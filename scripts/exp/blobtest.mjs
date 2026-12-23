// Writes compressible large values into a fresh store and reports SST and blob bytes.
import { readdirSync, statSync } from 'node:fs';
import { keepAlive } from './db.mjs';

const [path, kind] = process.argv.slice(2);
if (kind !== 'none') process.env.SURREAL_ROCKSDB_BLOB_COMPRESSION_TYPE = kind;
const { Surreal, Table } = await import('surrealdb');
const { createNodeEngines } = await import('@surrealdb/node');
const db = new Surreal({ engines: createNodeEngines() });
await db.connect(`rocksdb:${path}`, { namespace: 'a', database: 'b' });
const text = Array.from({ length: 400 }, (_, i) => `line ${i % 37} quantization kernel benchmark result ${i % 11}`).join('\n');
const rows = Array.from({ length: 2000 }, (_, i) => ({ n: i, text: `${i}\n${text}` }));
for (let i = 0; i < rows.length; i += 200) await db.insert(new Table('t'), rows.slice(i, i + 200));
await db.close();
const sizes = {};
for (const name of readdirSync(path)) {
  const ext = name.split('.').pop();
  sizes[ext] = (sizes[ext] ?? 0) + statSync(`${path}/${name}`).size;
}
console.log(kind, JSON.stringify(sizes));
clearInterval(keepAlive);
