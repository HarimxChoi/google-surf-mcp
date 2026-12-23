// Checks whether a multi-word full-text query needs every word (AND) or any word (OR).
import { keepAlive } from './db.mjs';
const { Surreal } = await import('surrealdb');
const { createNodeEngines } = await import('@surrealdb/node');
const db = new Surreal({ engines: createNodeEngines() });
await db.connect(`rocksdb:${process.argv[2]}`, { namespace: 'a', database: 'b' });
const run = async (sql, vars) => (await db.query(sql, vars).collect());
await run('DEFINE ANALYZER IF NOT EXISTS research_text TOKENIZERS blank, class, camel FILTERS lowercase');
await run('DEFINE INDEX IF NOT EXISTS t_text ON TABLE t FIELDS text FULLTEXT ANALYZER research_text BM25');
await run("CREATE t:1 SET text = 'Fisher decomposition of logit change'; CREATE t:2 SET text = 'hadamard matrix twenty'; CREATE t:3 SET text = 'logit lens tutorial'");
for (const query of ['Fisher decomposition', 'Fisher decomposition unrelatedword', 'logit change', 'logit', 'merging the ranked lists of several searches']) {
  const [rows] = await run('SELECT id, search::score(0) AS s FROM t WHERE text @0,OR@ $q ORDER BY s DESC', { q: query });
  console.log(JSON.stringify(query), '->', rows.map(r => String(r.id)).join(', ') || '(none)');
}
await db.close(); clearInterval(keepAlive); process.exit(0);
