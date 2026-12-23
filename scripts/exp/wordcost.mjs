// Test copy only: cost of single-word lookups per table, by query form, to see where partial matching spends its time.
import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]); const P = 'project-b', W = 'project-a';
const words = (process.argv[3] ?? 'test,quantization,weights,function,gpu,gemm,attention,2048,header,runner').split(',');
const F = {
  source_all: ['SELECT record::id(id) AS h, search::score(0) AS s FROM source_body WHERE text @0@ $word', {}],
  source_id_only: ['SELECT VALUE record::id(id) FROM source_body WHERE text @0@ $word', {}],
  source_top: ['SELECT record::id(id) AS h, search::score(0) AS s FROM source_body WHERE text @0@ $word ORDER BY s DESC LIMIT 500', {}],
  source_count: ['SELECT count() FROM source_body WHERE text @0@ $word GROUP ALL', {}],
  chunk_all: ['SELECT id, document_id, chunk_index, chunk_set_id, search::score(0) AS s FROM chunk WHERE text @0@ $word', {}],
  chunk_id: ['SELECT id, search::score(0) AS s FROM chunk WHERE text @0@ $word', {}],
  graph_W: ['SELECT node_id, search::score(0) AS s FROM graph_search_node WHERE project_id = $p AND text @0@ $word', { p: W }],
  graph_id: ['SELECT id, search::score(0) AS s FROM graph_search_node WHERE text @0@ $word', {}],
};
for (const pass of [1, 2]) for (const [name, [sql, vars]] of Object.entries(F)) {
  const out = [];
  for (const word of words) { const t = performance.now(); const [r] = await q(db, sql, { ...vars, word }); out.push(`${word}:${r[0]?.count ?? r.length}/${Math.round(performance.now() - t)}`); }
  console.log(pass, name.padEnd(15), out.join(' '));
}
const [n] = await q(db, 'SELECT count() AS n, math::sum(string::len(text)) AS chars FROM source_body GROUP ALL'); console.log('source bodies', JSON.stringify(n));
await db.close(); clearInterval(keepAlive); process.exit(0);
