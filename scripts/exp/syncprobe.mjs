// New small stores only: time of an index build under different disk settings. usage: node syncprobe.mjs <new root>  [ENV=..]
import { ResearchStore } from '../../build/research/store.js'; import { Table, RecordId } from 'surrealdb';
const [root, ...env] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/.test(root)) throw new Error('refusing the live store');
for (const e of env) { const i = e.indexOf('='); process.env[e.slice(0, i)] = e.slice(i + 1); }
setInterval(() => {}, 1000);
const store = new ResearchStore(root, undefined, Infinity, undefined, undefined, undefined, 60_000), db = await store.open();
await db.query('REMOVE INDEX IF EXISTS graph_search_text ON TABLE graph_search_node').collect();
let t = Date.now();
for (let b = 0; b < 40; b++) await db.query('UPDATE type::table("graph_search_node") SET x = 1 LIMIT 0; CREATE research_probe SET n = $b', { b }).collect().catch(() => db.query('CREATE research_probe SET n = $b', { b }).collect());
const commits = Date.now() - t;
const words = Array.from({ length: 3000 }, (_, i) => `w${(i * 7919) % 100003}`);
await db.insert(new Table('graph_search_node'), Array.from({ length: 6000 }, (_, i) => ({ id: new RecordId('graph_search_node', `p${i}`), project_id: 'p', projection_id: 'g', node_id: `n${i}`, text: Array.from({ length: 30 }, (_, j) => words[(i * 31 + j * 17) % 3000]).join(' ') })));
t = Date.now();
await db.query('DEFINE INDEX graph_search_text ON TABLE graph_search_node FIELDS text FULLTEXT ANALYZER research_text BM25 CONCURRENTLY').collect();
for (;;) { const [i] = await db.query('INFO FOR INDEX graph_search_text ON TABLE graph_search_node').collect(); if ((i.building?.status ?? 'ready') === 'ready') break; if (Date.now() - t > 85_000) { console.log('unfinished', JSON.stringify(i.building)); break; } await new Promise(r => setTimeout(r, 200)); }
console.log(env.join(' ') || 'default', '| 40 small commits', commits, 'ms | index of 6000 rows', Date.now() - t, 'ms'); process.exit(0);
