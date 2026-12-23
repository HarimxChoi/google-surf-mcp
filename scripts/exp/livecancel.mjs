// Cancels the saved unfinished jobs of the live store with the installed product's own cancelJob. The saved list allows restoring them.
import { readFileSync } from 'node:fs';
import { ResearchService } from '../../build/research/service.js';
const saved = JSON.parse(readFileSync('./notes/live-unfinished-jobs-20261222.json', 'utf8'));
const service = new ResearchService({ enabled: true, root: process.env.SURF_RESEARCH_ROOT, openTimeoutMs: 400000 });
service.recoveredDirtyProjects = true; // do not resume the jobs that are about to be cancelled
await service.store.open(); const started = Date.now(); let next = 0, done = 0; const errors = {};
await Promise.all(Array.from({ length: 8 }, async () => { for (;;) { const job = saved[next++]; if (!job) return;
  for (let attempt = 1; ; attempt++) {
    try { const r = await service.cancelJob(job.project_id, job.job_id, 'operator request 2026-12-22'); if (r.status === 'cancelled') done++; else errors[`already ${r.status}`] = (errors[`already ${r.status}`] ?? 0) + 1; break; }
    catch (error) { if (attempt < 10 && /conflict|busy|retried/i.test(error.message)) { await new Promise(r => setTimeout(r, 50 * attempt)); continue; } const m = error.message.slice(0, 120); errors[m] = (errors[m] ?? 0) + 1; break; }
  }
  if ((done % 500) === 0) console.log(done, Math.round((Date.now() - started) / 1000), 's'); } }));
console.log('saved', saved.length, 'cancelled', done, 'other', JSON.stringify(errors), Math.round((Date.now() - started) / 1000), 's');
console.log('unfinished now', (await service.store.listPendingKnowledgeJobs()).length);
await service.close(); process.exit(0);
