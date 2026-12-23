// Are the gold functions vendored copies, and how duplicated is code_symbol?
import { createHash } from 'node:crypto';
import { openStore, q, keepAlive } from './db.mjs';
const db = await openStore(process.argv[2]);
const P = 'project-a';
const [[proj]] = await q(db, 'SELECT active_graph_projection_id AS a FROM project WHERE project_id = $p', { p: P });
for (const [needle, goldPath] of [['def get_had20', 'matmul_had.py'], ['def compute_score', 'eora.py']]) {
  const [rows] = await q(db, 'SELECT node_id, text FROM graph_search_node WHERE projection_id = $a AND string::contains(text, $s)', { a: proj.a, s: needle });
  const groups = new Map();
  for (const r of rows) {
    const [, head, ...rest] = r.text.split('\n');
    const body = createHash('sha256').update(rest.join('\n').replace(/\s+/g, ' ')).digest('hex').slice(0, 8);
    groups.set(body, [...(groups.get(body) ?? []), head.split(' ').slice(3).join(' ')]);
  }
  console.log(needle, rows.length, 'rows; identical-body groups:');
  for (const [k, v] of groups) console.log('  ', k, v.length, v.slice(0, 4).join(' | '), v.some(p => p.includes(goldPath)) ? '(gold path here)' : '');
}
clearInterval(keepAlive); process.exit(0);
