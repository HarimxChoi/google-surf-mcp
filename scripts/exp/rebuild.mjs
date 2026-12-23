// Rebuilds the graph search full-text index without the service timeout, compacts, and reports bytes.
// usage: node rebuild.mjs <store-root>
import { readdirSync, statSync } from 'node:fs';
import { keepAlive, openStore, q } from './db.mjs';

const [root] = process.argv.slice(2);
const db = await openStore(root);
let started = Date.now();
await q(db, 'REBUILD INDEX graph_search_text ON TABLE graph_search_node');
const rebuildMs = Date.now() - started;
started = Date.now();
await q(db, 'ALTER SYSTEM COMPACT');
const compactMs = Date.now() - started;
const close = db.close();
await Promise.race([close, new Promise(r => setTimeout(r, 120_000))]);
const dir = `${root}/surreal/rocksdb`;
const bytes = { sst: 0, blob: 0, other: 0, total: 0 };
for (const name of readdirSync(dir)) {
  const size = statSync(`${dir}/${name}`).size;
  bytes[name.endsWith('.sst') ? 'sst' : name.endsWith('.blob') ? 'blob' : 'other'] += size;
  bytes.total += size;
}
console.log(JSON.stringify({ root, rebuild_ms: rebuildMs, compact_ms: compactMs, bytes }));
clearInterval(keepAlive);
process.exit(0);
