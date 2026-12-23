// Adds one vector per distinct function to the code index. usage: SURF_EXP_FUNCTION_CARDS=both node functionvectors.mjs <root> <threads> <project...>
import { ResearchService } from '../../build/research/service.js'; import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, threads, ...projects] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, vectorThreads: +threads, vectorBatchSize: 8, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL }); s.recoveredDirtyProjects = true; const store = s.maintenanceStore(), db = await store.open();
const count = async p => { const [r] = await db.query("SELECT count() AS n FROM retrieval_vector WHERE project_id = $p AND source_family = 'code' GROUP ALL", { p }).collect(); return r[0]?.n ?? 0; };
for (const p of projects) { const before = await count(p), t = Date.now(); console.log(new Date().toTimeString().slice(0, 8), p, 'code vectors', before);
  const timer = setInterval(() => console.log(`  [${Math.round((Date.now() - t) / 1000)} s] rss ${Math.round(process.memoryUsage().rss / 1048576)} MB`), 300000);
  const job = await s.materializeRetrievalIndex(p, 'code'); clearInterval(timer);
  console.log(p, 'code vectors', await count(p), 'job', job?.status, Math.round((Date.now() - t) / 1000), 's'); }
console.log('finished'); process.exit(0);
