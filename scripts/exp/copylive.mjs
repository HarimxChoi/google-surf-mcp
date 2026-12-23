// Test copies only: copies the rows in use into a new store, then builds the text and vector indexes there. usage: node copylive.mjs <source copy> <new root>
import { cp, mkdir, readdir, stat } from 'node:fs/promises'; import { existsSync } from 'node:fs'; import { join } from 'node:path'; import { Table } from 'surrealdb';
Object.assign(process.env, { SURREAL_DATASTORE_SYNC_DATA: 'never', SURREAL_ROCKSDB_BLOB_COMPRESSION_TYPE: 'zstd', SURREAL_ROCKSDB_THREAD_COUNT: '4', SURREAL_ROCKSDB_JOBS_COUNT: '4', SURREAL_ROCKSDB_ENABLE_BLOB_GC: 'false', SURREAL_ROCKSDB_WRITE_BUFFER_SIZE: String(128 << 20), SURREAL_ROCKSDB_MAX_WRITE_BUFFER_NUMBER: '8' });
const { ResearchStore } = await import('../../build/research/store.js'); const { ResearchService } = await import('../../build/research/service.js');
const [src, dst] = process.argv.slice(2); for (const r of [src, dst]) if (/google-surf-mcp[\\/]research/.test(r)) throw new Error('refusing the live store');
if (existsSync(join(dst, 'surreal'))) throw new Error('the new root already has a store');
setInterval(() => {}, 1000); const T = Date.now(), sec = t => ((Date.now() - t) / 1000).toFixed(1);
await mkdir(dst, { recursive: true }); for (const d of ['graphs', 'archive']) if (existsSync(join(src, d))) await cp(join(src, d), join(dst, d), { recursive: true });
const open = async root => new ResearchStore(root, undefined, Infinity, undefined, undefined, undefined, 90_000).open();
const service = new ResearchService({ enabled: true, root: dst, queryTimeoutMs: Infinity, openTimeoutMs: 90_000 }); const a = await open(src), b = await service.maintenanceStore().open();
const q = async (db, text, v) => (await db.query(text, v).collect())[0]; console.log('opened', sec(T));
const later = []; // text and vector indexes wait until the rows are in
const tables = Object.keys((await q(a, 'INFO FOR DB')).tables).sort();
for (const t of tables) for (const [name, ddl] of Object.entries((await q(a, `INFO FOR TABLE ${t}`)).indexes)) if (/FULLTEXT|HNSW/.test(ddl)) { later.push([t, name, ddl]); await q(b, `REMOVE INDEX IF EXISTS ${name} ON TABLE ${t}`); }
const active = await q(a, 'SELECT project_id, active_code_snapshot_id ?? active_source_snapshot_id AS snapshot_id FROM project');
const counts = {}; let retries = 0;
const put = async (t, rows) => { for (let n = 0; ; n++) try { return await b.query('INSERT INTO $t $rows RETURN NONE', { t: new Table(t), rows }).collect(); } catch (e) { if (n > 20 || !/conflict/i.test(e.message)) throw e; retries++; await new Promise(r => setTimeout(r, 50 * (n + 1))); } };
for (const t of tables) await q(b, `DELETE ${t} RETURN NONE`); // rows the new store made for itself
const todo = tables.filter(t => t !== 'graph_search_node');
await Promise.all([0, 1, 2].map(async () => { for (let t; (t = todo.shift());) {
  let at = Date.now(), ids = [];
  if (t === 'code_symbol' || t === 'code_relation') for (const p of active) ids = ids.concat(await q(a, `SELECT VALUE id FROM ${t} WHERE project_id = $project_id AND snapshot_id = $snapshot_id`, p));
  else ids = await q(a, `SELECT VALUE id FROM ${t}`);
  const listed = sec(at); at = Date.now(); let next = 0; const size = /body|blob|chunk$|knowledge_job|revision/.test(t) ? 200 : 2000;
  await Promise.all([0, 1, 2, 3].map(async () => { while (next < ids.length) { const part = ids.slice(next, next += size); const rows = await q(a, 'SELECT * FROM $ids', { ids: part }); await put(t, rows); } }));
  counts[t] = ids.length; if (Date.now() - at > 1500 || Number(listed) > 1.5) console.log(t, ids.length, 'rows | list', listed, 's | copy', sec(at), 's');
} }));
console.log('rows copied', sec(T), 'retries', retries); let t0 = Date.now(); console.log('graph rows', JSON.stringify(await service.maintenanceStore().rewriteGraphSearchRows()), sec(t0));
t0 = Date.now(); for (const [t, , ddl] of later) await q(b, `${ddl} CONCURRENTLY`);
const wait = new Map(later.map(x => [x[1], x])); while (wait.size) { for (const [name, [t]] of wait) { const i = await q(b, `INFO FOR INDEX ${name} ON TABLE ${t}`), s = i.building?.status ?? 'ready'; if (i.building?.error || s === 'error') throw new Error(name + JSON.stringify(i)); if (s === 'ready') { console.log('index', name, sec(t0), 's'); wait.delete(name); } } await new Promise(r => setTimeout(r, 500)); }
let bad = 0; for (const t of Object.keys(counts)) { const n = (await q(b, `SELECT count() AS n FROM ${t} GROUP ALL`))[0]?.n ?? 0; if (n !== counts[t]) { bad++; console.log('COUNT DIFFERS', t, counts[t], n); } }
let bytes = 0; const dir = join(dst, 'surreal', 'rocksdb'); for (const f of await readdir(dir)) bytes += (await stat(join(dir, f))).size;
console.log('done', sec(T), 's | tables with a different count', bad, '| size GB', (bytes / 1e9).toFixed(2), '| memory GB', (process.memoryUsage().rss / 1e9).toFixed(1)); process.exit(0);
