// Opens a store, runs ALTER SYSTEM COMPACT, closes, and appends {label, bytes} to an output file.
// usage: node compact.mjs <store-root> <label> <out.jsonl>
import { appendFileSync, readdirSync, statSync } from 'node:fs';
import { keepAlive, openStore, q } from './db.mjs';
const [root, label, out] = process.argv.slice(2);
const db = await openStore(root);
const started = Date.now();
await q(db, 'ALTER SYSTEM COMPACT');
const ms = Date.now() - started;
await Promise.race([db.close(), new Promise(r => setTimeout(r, 300_000))]);
const dir = `${root}/surreal/rocksdb`;
const bytes = { sst: 0, blob: 0, other: 0, total: 0 };
for (const name of readdirSync(dir)) {
  const size = statSync(`${dir}/${name}`).size;
  bytes[name.endsWith('.sst') ? 'sst' : name.endsWith('.blob') ? 'blob' : 'other'] += size;
  bytes.total += size;
}
appendFileSync(out, JSON.stringify({ label, root, compact_ms: ms, bytes }) + '\n');
console.log(JSON.stringify({ label, compact_ms: ms, bytes }));
clearInterval(keepAlive);
process.exit(0);
