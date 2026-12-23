// Why are the gold rows missing from graph_search_node?
import { openStore, q, keepAlive } from './db.mjs';
const db = await openStore(process.argv[2]);
const P = 'project-a';
const one = async (label, sql, vars) => { const [r] = await q(db, sql, { p: P, ...vars }); console.log(label, JSON.stringify(r).slice(0, 400)); };
await one('symbols total', 'SELECT count() AS n FROM code_symbol WHERE project_id = $p GROUP ALL');
await one('symbol get_had20', 'SELECT symbol_id, source_entry_id, kind FROM code_symbol WHERE project_id = $p AND name = $n LIMIT 2', { n: 'get_had20' });
await one('symbol rows in graph index', "SELECT count() AS n FROM graph_search_node WHERE project_id = $p AND kind = 'symbol' GROUP ALL");
await one('graph rows by kind', 'SELECT kind, count() AS n FROM graph_search_node WHERE project_id = $p GROUP BY kind');
await one('blob with merge_lists', "SELECT blob_id FROM content_blob WHERE string::contains(text, 'def merge_lists') LIMIT 2");
clearInterval(keepAlive); process.exit(0);
