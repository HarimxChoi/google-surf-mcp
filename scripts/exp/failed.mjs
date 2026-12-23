// Groups failed background jobs by kind and error text. Test copies only. usage: node failed.mjs <store-root>
import { ResearchService } from '../../build/research/service.js';
const [root] = process.argv.slice(2);
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const db = await new ResearchService({ enabled: true, root, openTimeoutMs: 120000 }).maintenanceStore().open();
const [[sample]] = await db.query("SELECT * OMIT affected_source_ids FROM knowledge_job WHERE status = 'failed' LIMIT 1").collect();
console.log('fields', Object.keys(sample).join(', '));
const [rows] = await db.query("SELECT kind, schema_version, error, last_error, failure, created_at FROM knowledge_job WHERE status = 'failed'").collect();
const text = row => String(row.error?.message ?? row.error ?? row.last_error ?? row.failure ?? '').replace(/[0-9a-f]{8,}|\d+/g, '#').slice(0, 140);
const groups = {};
for (const row of rows) { const key = `${row.kind} | ${text(row)}`; groups[key] ??= { n: 0, months: {} }; groups[key].n++; const m = String(row.created_at).slice(0, 7); groups[key].months[m] = (groups[key].months[m] ?? 0) + 1; }
for (const [key, value] of Object.entries(groups).sort((a, b) => b[1].n - a[1].n).slice(0, 15)) console.log(value.n, key, JSON.stringify(value.months));
process.exit(0);
