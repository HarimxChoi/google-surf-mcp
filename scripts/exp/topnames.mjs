// Name the graph lane's top-10 hits for q117 and q119 (symbol ids -> function and file).
import { readFileSync } from 'node:fs';
import { openStore, q, keepAlive } from './db.mjs';
const db = await openStore(process.argv[2]);
const rows = readFileSync(process.argv[3], 'utf8').trim().split('\n').map(l => JSON.parse(l));
for (const r of rows.filter(r => ['q117', 'q119'].includes(r.qid))) {
  console.log(r.qid);
  for (const [i, id] of r.top.graph.entries()) {
    const [s] = await q(db, 'SELECT name, source_entry_id FROM code_symbol WHERE symbol_id = $s LIMIT 1', { s: id });
    let where = '';
    if (s[0]) { const [e] = await q(db, 'SELECT root, path FROM project_source_entry WHERE entry_id = $e LIMIT 1', { e: s[0].source_entry_id }); where = `${s[0].name} @ ${e[0]?.root}/${e[0]?.path}`; }
    console.log(`  ${i + 1}. ${id.slice(0, 40)} ${where}`);
  }
}
clearInterval(keepAlive); process.exit(0);
