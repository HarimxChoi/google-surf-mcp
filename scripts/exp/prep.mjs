// Prepares an extracted store: settles startup recovery work, then applies the schema statement by statement.
// usage: node prep.mjs <store-root> <store.ts path> [hnsw-type]
import { readFile } from 'node:fs/promises';
import { keepAlive, openStore, q } from './db.mjs';

const [root, storeTs, hnswType = 'F32'] = process.argv.slice(2);
const db = await openStore(root);
const [pending] = await q(db, "SELECT kind, status, count() AS n FROM knowledge_job WHERE status IN ['queued', 'running'] GROUP BY kind, status");
console.error('pending jobs', JSON.stringify(pending));
await q(db, "UPDATE knowledge_job SET status = 'cancelled', error = 'settled for offline experiment' WHERE status IN ['queued', 'running']");
const [dirty] = await q(db, 'SELECT project_id, graph_dirty_at, active_graph_dirty_at FROM project WHERE graph_dirty_at != NONE AND graph_dirty_at != active_graph_dirty_at');
console.error('dirty projects', JSON.stringify(dirty));
await q(db, 'UPDATE project SET active_graph_dirty_at = graph_dirty_at WHERE graph_dirty_at != NONE');

const source = await readFile(storeTs, 'utf8');
const schema = source.slice(source.indexOf('const SCHEMA = `') + 16, source.indexOf('`;', source.indexOf('const SCHEMA = `')));
const statements = schema.split(';').map(s => s.trim()).filter(Boolean);
statements.push(`DEFINE INDEX IF NOT EXISTS retrieval_vector_embedding ON TABLE retrieval_vector FIELDS embedding HNSW DIMENSION 384 TYPE ${hnswType} DIST COSINE`);
for (const raw of statements) {
  const index = raw.match(/^DEFINE INDEX IF NOT EXISTS (\w+) ON TABLE (\w+)/);
  const statement = index ? `${raw} CONCURRENTLY` : raw;
  const started = Date.now();
  if (index) await q(db, `REMOVE INDEX IF EXISTS ${index[1]} ON TABLE ${index[2]}`);
  await q(db, statement);
  if (index) {
    for (;;) {
      const [info] = await q(db, `INFO FOR INDEX ${index[1]} ON ${index[2]}`);
      const status = info?.building?.status ?? info?.building ?? 'ready';
      if (status === 'ready' || status === 'built') break;
      if (status === 'error' || info?.building?.error) throw new Error(`${index[1]}: ${JSON.stringify(info)}`);
      if ((Date.now() - started) % 30000 < 2000) console.error(`  ${index[1]} ${JSON.stringify(info).slice(0, 160)}`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  const ms = Date.now() - started;
  if (ms > 500 || statement.includes('FULLTEXT') || statement.includes('HNSW')) console.error(`${ms} ms  ${statement.slice(0, 110)}`);
}
console.error('schema applied');
await db.close();
clearInterval(keepAlive);
