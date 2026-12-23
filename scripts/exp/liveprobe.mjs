// Test copies only: how many rows are in use, how large they are and how fast they can be read. usage: node liveprobe.mjs <store copy>
import { ResearchStore } from '../../build/research/store.js';
const root = process.argv[2]; if (/google-surf-mcp[\\/]research/.test(root)) throw new Error('refusing the live store');
setInterval(() => {}, 1000); const start = Date.now(), left = () => 95_000 - (Date.now() - start);
const db = await new ResearchStore(root, undefined, Infinity, undefined, undefined, undefined, 90_000).open(); console.log('open', Date.now() - start);
const q = async (label, text) => { if (left() < 0) return; const s = Date.now(); const r = await Promise.race([db.query(text).collect().then(x => x[0]), new Promise(d => setTimeout(() => d('over time'), Math.max(1, left())))]); console.log(label, JSON.stringify(r)?.slice(0, 700), Date.now() - s, 'ms'); return r; };
await q('projects', 'SELECT count() AS n, count(active_graph_projection_id != NONE) AS graphs FROM project GROUP ALL');
await q('vectors', 'SELECT count() AS n FROM retrieval_vector GROUP ALL');
await q('bodies', 'SELECT count() AS n FROM source_body GROUP ALL');
await q('entries', 'SELECT count() AS n FROM project_source_entry GROUP ALL');
await q('graph rows', 'SELECT count() AS n FROM graph_search_node GROUP ALL');
await q('body sample', 'SELECT count() AS n, math::sum(string::len(text)) AS chars FROM (SELECT text FROM source_body LIMIT 2000) GROUP ALL');
await q('graph sample', 'SELECT count() AS n, math::sum(string::len(text)) AS chars FROM (SELECT text FROM graph_search_node LIMIT 5000) GROUP ALL');
await q('chunk sample', 'SELECT count() AS n, math::sum(string::len(text)) AS chars FROM (SELECT text FROM chunk LIMIT 5000) GROUP ALL');
await q('code in use', 'SELECT count() AS n FROM code_symbol WHERE [project_id, snapshot_id] IN (SELECT VALUE [project_id, active_code_snapshot_id ?? active_source_snapshot_id] FROM project) GROUP ALL');
process.exit(0);
