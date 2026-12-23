// How many code passages a project should have as vectors, and how many it has.
import { ResearchService } from '../../build/research/service.js'; const [root, ...ps] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000 }); s.recoveredDirtyProjects = true; const db = await s.maintenanceStore().open();
for (const p of ps) { const t = Date.now(), items = await s.buildRetrievalItems(p, 'code'); const [ids] = await db.query("SELECT VALUE item_id FROM retrieval_vector WHERE project_id = $p AND source_family = 'code'", { p }).collect(); const have = new Set(ids);
  for (const kind of ['source:', 'function:']) { const mine = items.filter(i => i.item_id.startsWith(kind)); console.log(p.slice(0, 26), kind, 'items', mine.length, 'distinct texts', new Set(mine.map(i => i.text)).size, 'with vector', mine.filter(i => have.has(i.item_id)).length); }
  console.log('  built in', Date.now() - t, 'ms'); } process.exit(0);
