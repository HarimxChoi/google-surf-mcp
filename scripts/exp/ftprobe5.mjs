// Plain BM25 rank of the gold row (OR match) and whether the gold function was parsed at all.
import { openStore, q, keepAlive } from './db.mjs';
const db = await openStore(process.argv[2]);
const cases = [
  ['q079', 'how the ranked lists of several searches are merged into one', 'SOURCE:llama_metric:0', null],
  ['q087', 'background job stopped because free memory was below the limit', 'memory limit failure', null],
  ['q107', 'convert a number to a short text with a unit', 'def format_size', '_to_cute_constant'],
  ['q117', 'compute the score of a page from its word counts and its length', 'def compute_score', 'eora_compute_lora'],
  ['q119', 'fixed table returned as an array of numbers', 'def get_had20', 'get_had20'],
];
for (const [qid, text, needle, sym] of cases) {
  const [gold] = await q(db, 'SELECT node_id FROM graph_search_node WHERE string::contains(text, $s)', { s: needle });
  const ids = new Set(gold.map(g => String(g.node_id)));
  const [rows] = await q(db, 'SELECT node_id, search::score(0) AS s FROM graph_search_node WHERE text @0,OR@ $t ORDER BY s DESC LIMIT 2000', { t: text });
  const rank = rows.findIndex(r => ids.has(String(r.node_id))) + 1;
  let parsed = '';
  if (sym) { const [s] = await q(db, 'SELECT count() AS n FROM code_symbol WHERE name = $n GROUP ALL', { n: sym }); parsed = ` | code_symbol rows ${s[0]?.n ?? 0}`; }
  console.log(qid, 'gold rows in graph index', gold.length, '| BM25-OR rank', rank || '>2000', 'of', rows.length + parsed);
}
clearInterval(keepAlive); process.exit(0);
