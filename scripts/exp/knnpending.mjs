// Does the embedded engine ever move new vectors into the HNSW graph? Fresh store: vector search time as vectors grow, then after waiting.
import { Surreal, Table } from 'surrealdb'; import { createNodeEngines } from '@surrealdb/node'; import { mkdtempSync } from 'node:fs';
const dir = mkdtempSync('./test-data/knn/s-').replaceAll('\\', '/');
process.env.SURREAL_ROCKSDB_BLOCK_CACHE_SIZE = String(512 * 2 ** 20);
const db = new Surreal({ engines: createNodeEngines() }); await db.connect(`rocksdb:${dir}`); await db.use({ namespace: 'n', database: 'd' });
await db.query('DEFINE TABLE v SCHEMALESS; DEFINE INDEX e ON TABLE v FIELDS embedding HNSW DIMENSION 384 TYPE F32 DIST COSINE;').collect();
const vec = () => Array.from({ length: 384 }, () => Math.random() - 0.5), q = vec();
const time = async label => { const ms = []; for (let i = 0; i < 5; i++) { const t = performance.now(); await db.query('SELECT id FROM v WHERE embedding <|10,40|> $q', { q }).collect(); ms.push(performance.now() - t); } ms.sort((a, b) => a - b); console.log(label, 'median', ms[2].toFixed(1), 'ms'); };
let n = 0; for (const target of [2000, 8000, 32000]) { while (n < target) { await db.insert(new Table('v'), Array.from({ length: 500 }, () => ({ embedding: vec() }))); n += 500; } await time(`${n} vectors, right after insert`); }
const c0 = process.cpuUsage(); await new Promise(r => setTimeout(r, 40000)); const c = process.cpuUsage(c0); console.log('cpu while waiting 40 s:', ((c.user + c.system) / 1e6).toFixed(1), 's'); await time(`${n} vectors, after 40 s`);
await db.close(); process.exit(0);
