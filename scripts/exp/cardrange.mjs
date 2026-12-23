// Function texts by record id range, and how many are copies. usage: cardrange.mjs <root> <code project> <vector project>
import { ResearchService } from '../../build/research/service.js';
const [root, code, vec] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, fastSearch: true }); s.recoveredDirtyProjects = true; await s.listProjects(); const st = s.maintenanceStore(), db = await st.searchIndexes.open();
const time = async (name, f) => { const t = performance.now(), r = await f(); console.log(name, Math.round(performance.now() - t), 'ms', r); };
const snap = (await st.getProject(code)).function_cards_snapshot_id; const F = '[entry_id, path, name, start_line, end_line, span_start, span_end, content_hash, clone, text]';
const hex = [...'0123456789abcdef'], bounds = hex.map((h, i) => [`${snap}_${h}`, i < 15 ? `${snap}_${hex[i + 1]}` : `${snap}_g`]);
const ranges = async (fields, n) => { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < bounds.length) { const [a, b] = bounds[i++]; const [r] = await db.query(`SELECT VALUE ${fields} FROM type::record('code_card', $a)..type::record('code_card', $b)`.replace("type::record('code_card', $a)..type::record('code_card', $b)", `code_card:⟨${a}⟩..⟨${b}⟩`)).collect(); out.push(...r); } })); return out; };
let light;
for (const n of [1, 4]) await time(`ranges full x${n}`, async () => (await ranges(F, n)).length);
await time('ranges light x4', async () => { light = await ranges('[id, clone]', 4); return `${light.length}, distinct ${new Set(light.map(r => r[1])).size}`; });
await time('vectors one query', async () => (await db.query("SELECT VALUE [id, content_hash, source_id, embedding] FROM retrieval_vector WHERE project_id = $p AND source_family = 'document'", { p: vec }).collect())[0].length);
await time('vectors one query again', async () => (await db.query("SELECT VALUE [id, content_hash, source_id, embedding] FROM retrieval_vector WHERE project_id = $p AND source_family = 'document'", { p: vec }).collect())[0].length);
await s.close(); process.exit(0);
