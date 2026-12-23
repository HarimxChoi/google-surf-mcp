// Test copies only: rows deleted per second with and without the table's lookup indexes. usage: node delprobe.mjs <store copy> [ENV=..]
import { ResearchStore } from '../../build/research/store.js';
const [root, ...env] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/.test(root)) throw new Error('refusing the live store');
for (const e of env) { const i = e.indexOf('='); process.env[e.slice(0, i)] = e.slice(i + 1); }
setInterval(() => {}, 1000);
const t0 = Date.now(), store = new ResearchStore(root, undefined, Infinity, undefined, undefined, undefined, 60_000), db = await store.open();
const q = async (text, v) => (await db.query(text, v).collect())[0];
console.log('open', Date.now() - t0, 'ms');
const active = new Set((await q('SELECT VALUE active_code_snapshot_id ?? active_source_snapshot_id FROM project')).filter(Boolean));
let t = Date.now(); const rows = await q('SELECT VALUE [id, snapshot_id] FROM code_symbol LIMIT 260000'); console.log('listed', rows.length, Date.now() - t, 'ms');
const stale = rows.filter(r => r[1] && !active.has(r[1])).map(r => r[0]); console.log('stale', stale.length);
const run = async (label, n, size, lanes) => {
  const take = stale.splice(0, n), parts = []; for (let i = 0; i < take.length; i += size) parts.push(take.slice(i, i + size));
  t = Date.now(); await Promise.all(Array.from({ length: lanes }, async () => { for (let p; (p = parts.shift());) await db.query('DELETE $ids RETURN NONE', { ids: p }).collect(); }));
  console.log(label, take.length, 'rows', Date.now() - t, 'ms', Math.round(take.length / (Date.now() - t) * 1000), 'rows/s');
};
await run('with indexes, 5000 x1', 30000, 5000, 1); await run('with indexes, 5000 x4', 40000, 5000, 4);
for (const i of ['project', 'source', 'snapshot']) await q(`REMOVE INDEX IF EXISTS code_symbol_${i} ON TABLE code_symbol`);
await run('no indexes, 5000 x1', 40000, 5000, 1); await run('no indexes, 5000 x4', 60000, 5000, 4); await run('no indexes, 1000 x4', 40000, 1000, 4);
process.exit(0);
