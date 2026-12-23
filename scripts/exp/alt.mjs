import { keepAlive } from './db.mjs';
const [path, ...stmts] = process.argv.slice(2);
const { Surreal } = await import('surrealdb');
const { createNodeEngines } = await import('@surrealdb/node');
const db = new Surreal({ engines: createNodeEngines() });
await db.connect(`rocksdb:${path}`, { namespace: 'a', database: 'b' });
for (const s of stmts) {
  const t = Date.now();
  try { const r = await db.query(s).collect(); console.log('OK', s, Date.now() - t, 'ms', JSON.stringify(r).slice(0, 120)); }
  catch (e) { console.log('ERR', s, String(e.message).slice(0, 160)); }
}
await db.close(); clearInterval(keepAlive);
