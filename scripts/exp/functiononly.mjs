// Gives only the distinct functions of a project a vector, without the ordinary code passages. usage: SURF_EXP_FUNCTION_CARDS=both node functiononly.mjs <root> <threads> <project...>
import { createHash } from 'node:crypto'; import { ResearchService } from '../../build/research/service.js'; import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, threads, ...projects] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, vectorThreads: +threads, vectorBatchSize: 8, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL }); s.recoveredDirtyProjects = true; const store = s.maintenanceStore(), db = await store.open();
for (const p of projects) { const [ids] = await db.query("SELECT VALUE item_id FROM retrieval_vector WHERE project_id = $p AND source_family = 'code'", { p }).collect(), have = new Set(ids);
  const [models] = await db.query('SELECT VALUE embedding_model FROM retrieval_vector LIMIT 1').collect();
  const items = (await s.buildRetrievalItems(p, 'code')).filter(i => i.item_id.startsWith('function:') && !have.has(i.item_id)).sort((a, b) => a.text.length - b.text.length);
  console.log(new Date().toTimeString().slice(0, 8), p, 'functions to embed', items.length, 'model', models[0]); const t = Date.now(); let last = t;
  for (let i = 0; i < items.length; i += 96) { const page = items.slice(i, i + 96), rows = [];
    for (let j = 0; j < page.length; j += 8) { const part = page.slice(j, j + 8), out = await s.embeddings.embedPassages(part.map(x => x.text)); part.forEach((x, k) => rows.push(store.vectorRow(x, models[0], out[k]))); }
    await db.query('FOR $row IN $rows { UPSERT $row.id CONTENT $row.data RETURN NONE }', { rows: rows.map(({ id, ...data }) => ({ id, data })) }).collect();
    if (Date.now() - last > 120000) { last = Date.now(); console.log(`  [${Math.round((last - t) / 1000)} s] ${i + page.length}/${items.length}`); } }
  console.log(p, 'done', Math.round((Date.now() - t) / 1000), 's'); }
console.log('finished'); process.exit(0);
