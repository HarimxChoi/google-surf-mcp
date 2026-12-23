// Opens a store once with no open time limit so the write-ahead log is replayed, reports graph search rows, closes.
import { keepAlive, openStore, q } from './db.mjs';
const [root] = process.argv.slice(2);
const started = Date.now();
const db = await openStore(root);
const [rows] = await q(db, 'SELECT count() AS n FROM graph_search_node GROUP ALL');
console.log(JSON.stringify({ root, open_ms: Date.now() - started, graph_search_rows: rows[0]?.n }));
await Promise.race([db.close(), new Promise(r => setTimeout(r, 300_000))]);
clearInterval(keepAlive);
process.exit(0);
