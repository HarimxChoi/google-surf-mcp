// Summarizes queued and running background jobs of a store. Test copies only. usage: node jobs.mjs <store-root>
import { ResearchService } from '../../build/research/service.js';
const [root] = process.argv.slice(2);
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const db = await new ResearchService({ enabled: true, root, openTimeoutMs: 120000 }).maintenanceStore().open();
const [rows] = await db.query("SELECT kind, schema_version, status, project_id, created_at, updated_at FROM knowledge_job WHERE status IN ['queued', 'running']").collect();
const count = key => Object.entries(rows.reduce((all, row) => ({ ...all, [key(row)]: (all[key(row)] ?? 0) + 1 }), {})).sort((a, b) => b[1] - a[1]);
console.log('total', rows.length);
console.log('by kind/version/status', count(row => `${row.kind} | ${row.schema_version} | ${row.status}`));
console.log('projects', count(row => row.project_id).length, count(row => row.project_id).slice(0, 8));
const days = rows.map(row => String(row.created_at).slice(0, 10)).sort();
console.log('created from', days[0], 'to', days.at(-1), count(row => String(row.created_at).slice(0, 7)));
const [all] = await db.query('SELECT status, count() AS n FROM knowledge_job GROUP BY status').collect();
console.log('all jobs by status', JSON.stringify(all));
process.exit(0);
