// Item A, second method: drop graph_search_text, compact, define it again CONCURRENTLY and wait until ready, compact.
// usage: node rebuild3.mjs <store-root> <out.json>
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { keepAlive, openStore, q } from './db.mjs';
const [root, out] = process.argv.slice(2);
const dir = `${root}/surreal/rocksdb`;
const bytes = () => {
  const b = { sst: 0, blob: 0, other: 0, total: 0 };
  for (const name of readdirSync(dir)) {
    let size = 0;
    try { size = statSync(`${dir}/${name}`).size; } catch { continue; }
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
const db = await openStore(root);
step('opened');
let t = Date.now();
await q(db, 'REMOVE INDEX IF EXISTS graph_search_text ON TABLE graph_search_node');
step('removed', { ms: Date.now() - t });
t = Date.now();
await q(db, 'ALTER SYSTEM COMPACT');
step('removed_compacted', { ms: Date.now() - t });
t = Date.now();
await q(db, 'DEFINE INDEX graph_search_text ON TABLE graph_search_node FIELDS text FULLTEXT ANALYZER research_text BM25 CONCURRENTLY');
let status;
for (;;) {
  const [info] = await q(db, 'INFO FOR INDEX graph_search_text ON TABLE graph_search_node');
  status = info?.building?.status ?? JSON.stringify(info).slice(0, 200);
  if (status === 'ready' || /error/i.test(String(status))) break;
  await new Promise(r => setTimeout(r, 5000));
}
step('defined', { ms: Date.now() - t, status });
t = Date.now();
await q(db, 'ALTER SYSTEM COMPACT');
step('defined_compacted', { ms: Date.now() - t });
await Promise.race([db.close(), new Promise(r => setTimeout(r, 300_000))]);
step('closed');
clearInterval(keepAlive);
process.exit(0);
