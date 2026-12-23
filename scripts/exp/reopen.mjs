// Can one process close and reopen an embedded store? usage: node reopen.mjs <dir> <wait-ms>
import { Surreal } from 'surrealdb';
import { createNodeEngines } from '@surrealdb/node';
const [dir, wait] = process.argv.slice(2);
const keep = setInterval(() => {}, 1000);
for (let i = 0; i < 3; i++) {
  const started = Date.now(), db = new Surreal({ engines: createNodeEngines() });
  const opened = await Promise.race([db.connect(`rocksdb:${dir}`, { namespace: 'a', database: 'b' }).then(() => 'open', e => `error ${e.message}`), new Promise(r => setTimeout(() => r('hung 8 s'), 8000))]);
  const openMs = Date.now() - started, at = Date.now();
  if (opened === 'open') { await db.query('CREATE t SET a = 1').collect(); await db.close(); }
  console.log(i, opened, openMs, 'ms, close', Date.now() - at, 'ms');
  await new Promise(r => setTimeout(r, Number(wait)));
}
clearInterval(keep); process.exit(0);
