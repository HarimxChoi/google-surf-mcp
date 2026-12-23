// Test copy only: total time for one question's words with different row shapes, limits and parallelism.
import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
const words = 'tensorflow,retrieval,augmented,generation,forward,pass,document,scores,score,retrieved,contexts,context,test,function'.split(',');
const S = {
  'object, all rows': 'SELECT record::id(id) AS h, search::score(0) AS s FROM source_body WHERE text @0@ $word',
  'pair, all rows': 'SELECT VALUE [record::id(id), search::score(0)] FROM source_body WHERE text @0@ $word',
  'object, best 1000': 'SELECT record::id(id) AS h, search::score(0) AS s FROM source_body WHERE text @0@ $word ORDER BY s DESC LIMIT 1000',
  'count': 'SELECT count() FROM source_body WHERE text @0@ $word GROUP ALL',
  'graph node, all rows': "SELECT node_id, search::score(0) AS s FROM graph_search_node WHERE project_id = 'project-b' AND text @0@ $word",
  'graph node, best 1000': "SELECT node_id, project_id, search::score(0) AS s FROM graph_search_node WHERE text @0@ $word ORDER BY s DESC LIMIT 1000",
};
for (const [name, sql] of Object.entries(S)) for (const n of [1, 4, 14]) {
  const t = performance.now(); let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < words.length) await q(db, sql, { word: words[i++] }); }));
  console.log(name.padEnd(24), `parallel ${n}`.padEnd(12), Math.round(performance.now() - t), 'ms');
}
await db.close(); clearInterval(keepAlive); process.exit(0);
