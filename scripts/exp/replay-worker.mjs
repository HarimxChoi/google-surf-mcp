// One worker life: resumes the stored jobs and leaves at the memory limit, like the broker. Test copies only.
import { ResearchService } from '../../build/research/service.js';
import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, limitMb, requeue] = process.argv.slice(2);
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const service = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, vectorThreads: 4, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL });
const started = Date.now(), say = text => console.log(`  [${Math.round((Date.now() - started) / 1000)} s] ${text}`);
let peak = 0, drained = false;
setInterval(() => { const rss = process.memoryUsage.rss(); peak = Math.max(peak, rss); if (!drained && rss > limitMb * 2 ** 20 && service.status().background_jobs) { drained = true; void service.requestDrain(); say(`drain at ${Math.round(rss / 2 ** 20)} MB`); } }, 1000).unref();
await service.listProjects(); say('open');
if (requeue) say(`requeued ${JSON.stringify(await service.requeueJobs({ statuses: requeue.split(',') }))}`);
const db = await service.maintenanceStore().open();
setInterval(async () => { const h = await service.maintenanceStore().jobHealth(); const [now] = await db.query("SELECT project_id, kind, schema_version, stage, updated_at, completed_items, total_items FROM knowledge_job WHERE status = 'running' AND stage IN ['embedding', 'retrieval_publish', 'code_parse', 'code_publish', 'graph_analysis', 'graph_publish'] ORDER BY updated_at DESC LIMIT 1").collect().catch(() => [[]]); const j = now[0]; if (j) say(`${j.project_id.slice(0, 24)} ${j.schema_version} ${j.stage} ${j.completed_items}/${j.total_items}`); say(`queued ${h.queued} running ${h.running} failed ${h.failed} retrying ${h.retrying} rss ${Math.round(process.memoryUsage.rss() / 2 ** 20)} MB`); }, 30000).unref();
const keep = setInterval(() => {}, 1000);
for (let idle = 0; idle < 8;) { await service.waitForIdle(); await new Promise(r => setTimeout(r, 1000)); const s = service.status(); idle = s.background_jobs || s.scheduled_graph_jobs ? 0 : idle + 1; if (drained && !s.background_jobs) break; }
const h = await service.maintenanceStore().jobHealth();
const [sum] = await db.query("SELECT math::sum(attempts) AS attempts, count() AS n FROM knowledge_job GROUP ALL").collect();
say(`end: ${JSON.stringify(h)} attempts ${sum[0].attempts} jobs ${sum[0].n} peak ${Math.round(peak / 2 ** 20)} MB dirty ${(await service.maintenanceStore().listDirtyProjects()).length}`);
clearInterval(keep); await service.close(); process.exit(h.queued + h.running ? 10 : 0);
