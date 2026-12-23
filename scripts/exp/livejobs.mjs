// Reads unfinished and failed background jobs of the live store with the installed product's own code; writes only the output file.
import { writeFileSync } from 'node:fs';
import { ResearchService } from '../../build/research/service.js';
const service = new ResearchService({ enabled: true, root: process.env.SURF_RESEARCH_ROOT, openTimeoutMs: 400000 });
const t = Date.now(), db = await service.store.open(); console.log('open', Date.now() - t, 'ms');
const jobs = await service.store.listPendingKnowledgeJobs();
writeFileSync('./notes/live-unfinished-jobs-20261222.json', JSON.stringify(jobs));
const tally = (rows, key) => Object.entries(rows.reduce((a, r) => { const k = key(r); a[k] = (a[k] ?? 0) + 1; return a; }, {})).sort((a, b) => b[1] - a[1]);
console.log('unfinished', jobs.length);
for (const [k, n] of tally(jobs, r => `${r.kind} | ${r.schema_version} | ${r.status} | ${r.project_id}`).slice(0, 25)) console.log(' ', n, k);
console.log('created', JSON.stringify(tally(jobs, r => String(r.created_at).slice(0, 7)))); console.log('updated', JSON.stringify(tally(jobs, r => String(r.updated_at).slice(0, 10)).slice(0, 12)));
const [failed] = await db.query("SELECT job_id, project_id, kind, schema_version, stage, error, attempts, created_at, updated_at FROM knowledge_job WHERE status = 'failed'").collect();
writeFileSync('./notes/live-failed-jobs-20261222.json', JSON.stringify(failed));
const [all] = await db.query('SELECT status, count() AS n FROM knowledge_job GROUP BY status').collect(); console.log('all', JSON.stringify(all));
await service.close(); process.exit(0);
