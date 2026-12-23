// Test copies only: embedding speed by threads, batch size and order. usage: node embedspeed.mjs <root> <n> <threads> <batch> <sorted 0|1>
import { ResearchService } from '../../build/research/service.js'; import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, n, threads, batch, sorted] = process.argv.slice(2).map((v, i) => i ? Number(v) : v); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
setInterval(() => {}, 1000);
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, vectorThreads: threads, vectorBatchSize: batch, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL }); s.recoveredDirtyProjects = true; const db = await s.maintenanceStore().open();
const [ids] = await db.query('SELECT VALUE id FROM chunk').collect(); const step = Math.floor(ids.length / n);
let [texts] = await db.query('SELECT VALUE text FROM $ids', { ids: ids.filter((_, i) => i % step === 0).slice(0, n) }).collect();
if (sorted) texts.sort((a, b) => a.length - b.length);
await s.embeddings.embedPassages(['warm up']); const t = performance.now();
for (let i = 0; i < texts.length; i += batch) await s.embeddings.embedPassages(texts.slice(i, i + batch));
console.log(`threads ${threads} batch ${batch} sorted ${sorted}: ${(texts.length / (performance.now() - t) * 1000).toFixed(1)} texts/s, mean ${Math.round(texts.reduce((a, x) => a + x.length, 0) / texts.length)} chars`); process.exit(0);
