// Embeds real chunks and reports speed and a hash of the vectors. usage: node embedtime.mjs <root> <n>
import { createHash } from 'node:crypto'; import { ResearchService } from '../../build/research/service.js'; import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, n] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, vectorThreads: 4, vectorBatchSize: 8, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL }); s.recoveredDirtyProjects = true; const db = await s.maintenanceStore().open();
const [rows] = await db.query('SELECT VALUE text FROM chunk LIMIT 4000').collect(); const texts = rows.filter((_, i) => i % Math.floor(rows.length / n) === 0).slice(0, n);
await s.embeddings.embedPassages(['warm up']); const t = performance.now(), h = createHash('sha256'); let worst = 0;
for (let i = 0; i < texts.length; i += 8) for (const v of await s.embeddings.embedPassages(texts.slice(i, i + 8))) h.update(Buffer.from(new Float32Array(v).buffer));
console.log(`${texts.length} texts, mean ${Math.round(texts.reduce((a, x) => a + x.length, 0) / texts.length)} chars: ${(texts.length / (performance.now() - t) * 1000).toFixed(1)} texts/s, vectors ${h.digest('hex').slice(0, 16)}`); process.exit(0);
