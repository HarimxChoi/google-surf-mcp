// Full-copy test for item A: bytes as copied, after COMPACT alone, then after REBUILD INDEX + COMPACT.
// usage: node rebuild2.mjs <store-root> <out.json>
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { keepAlive, openStore, q } from './db.mjs';

const [root, out] = process.argv.slice(2);
const dir = `${root}/surreal/rocksdb`;
const bytes = () => {
  const b = { sst: 0, blob: 0, other: 0, total: 0 };
  for (const name of readdirSync(dir)) {
    const size = statSync(`${dir}/${name}`).size;
    b[name.endsWith('.sst') ? 'sst' : name.endsWith('.blob') ? 'blob' : 'other'] += size;
    b.total += size;
  }
  return b;
};
const log = { root, steps: [] };
const step = (name, extra = {}) => {
  log.steps.push({ name, at: new Date().toISOString(), bytes: bytes(), ...extra });
  writeFileSync(out, JSON.stringify(log, null, 1));
  console.log(JSON.stringify(log.steps.at(-1)));
};
step('as_copied');
const db = await openStore(root);
const [rows] = await q(db, 'SELECT count() AS n FROM graph_search_node GROUP ALL');
step('opened', { graph_search_rows: rows[0]?.n });
let t = Date.now();
await q(db, 'ALTER SYSTEM COMPACT');
step('compact_only', { ms: Date.now() - t });
t = Date.now();
await q(db, 'REBUILD INDEX graph_search_text ON TABLE graph_search_node');
const rebuildMs = Date.now() - t;
t = Date.now();
await q(db, 'ALTER SYSTEM COMPACT');
step('rebuild_and_compact', { rebuild_ms: rebuildMs, compact_ms: Date.now() - t });
await Promise.race([db.close(), new Promise(r => setTimeout(r, 120_000))]);
step('closed');
clearInterval(keepAlive);
process.exit(0);
