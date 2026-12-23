// For q117 and q119: the 16 text seeds the graph lane now gets, and where the gold function's row is.
import { openStore, q, keepAlive } from './db.mjs';
const db = await openStore(process.argv[2]);
const P = 'project-a';
const [[proj]] = await q(db, 'SELECT active_graph_projection_id AS a FROM project WHERE project_id = $p', { p: P });
const cases = [
  ['q117', 'compute low-rank LoRA compensation of quantization error using eigendecomposition of calibration scaling matrix and SVD', 'def eora_compute_lora', 'd0efc4ea378522ef94de306710478d62'],
  ['q119', 'hard-coded 20x20 Hadamard matrix returned as float tensor', 'def get_had20', 'bbfcc7332fe8091175f236dcf8d28987'],
];
for (const [qid, text, needle, sym] of cases) {
  const [seeds] = await q(db, `SELECT node_id, kind, search::score(0) AS s, string::slice(text, 0, 70) AS head FROM graph_search_node
    WHERE project_id IN [$p] AND projection_id IN [$a] AND text @0,OR@ $t ORDER BY s DESC LIMIT 16`, { p: P, a: proj.a, t: text });
  console.log(`\n${qid} seeds:`);
  seeds.forEach((r, i) => console.log(` ${i + 1}. ${r.kind} ${r.s.toFixed(2)} ${r.node_id.slice(0, 60)} | ${r.head.replace(/\n/g, ' ')}`));
  const [gold] = await q(db, 'SELECT node_id, kind, project_id, projection_id = $a AS active FROM graph_search_node WHERE string::contains(text, $s)', { s: needle, a: proj.a });
  console.log(` rows containing "${needle}":`, gold.map(g => `${g.kind} ${g.project_id === P ? 'workshop' : g.project_id} active=${g.active} ${g.node_id.slice(0, 50)}`).join(' ; '));
  const [s] = await q(db, 'SELECT name, source_entry_id, project_id FROM code_symbol WHERE symbol_id = $s', { s: sym });
  console.log(' gold symbol record:', JSON.stringify(s));
}
clearInterval(keepAlive); process.exit(0);
