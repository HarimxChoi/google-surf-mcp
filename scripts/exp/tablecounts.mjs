// Test copies only: rows per table. usage: node tablecounts.mjs <store copy>
import { ResearchStore } from '../../build/research/store.js';
const root = process.argv[2]; if (/google-surf-mcp[\\/]research/.test(root)) throw new Error('refusing the live store');
setInterval(() => {}, 1000); const t = Date.now();
const db = await new ResearchStore(root, undefined, Infinity, undefined, undefined, undefined, 90_000).open(); console.log('open', Date.now() - t);
const [info] = await db.query('INFO FOR DB').collect();
for (const x of Object.keys(info.tables)) { const s = Date.now(), n = (await db.query(`SELECT count() AS n FROM ${x} GROUP ALL`).collect())[0][0]?.n ?? 0; if (n > 1000 || x === 'graph_search_node') console.log(x, n, Date.now() - s, 'ms'); }
process.exit(0);
