import { openStore, q, keepAlive } from './db.mjs';
const db = await openStore(process.argv[2]);
for (const s of ['merge_lists', 'SOURCE:ranking:0', 'ranking']) {
  const [r] = await q(db, 'SELECT project_id, kind, string::len(text) AS n, string::slice(text, 0, 160) AS head FROM graph_search_node WHERE string::contains(text, $s) LIMIT 3', { s });
  console.log(s, '->', r.length, JSON.stringify(r).slice(0, 500));
}
clearInterval(keepAlive); process.exit(0);
