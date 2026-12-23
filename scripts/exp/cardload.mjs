// Function texts and vectors: one large read against parallel parts. usage: cardload.mjs <root> <code project> <vector project>
import { ResearchService } from '../../build/research/service.js'; import { RecordId, Table } from 'surrealdb';
const [root, code, vec] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, fastSearch: true }); s.recoveredDirtyProjects = true; await s.listProjects(); const st = s.maintenanceStore(), db = await st.searchIndexes.open();
const time = async (name, f) => { const t = performance.now(), r = await f(); console.log(name, Math.round(performance.now() - t), 'ms', r); };
const par = async (items, n, f) => { let i = 0, total = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) total += await f(items[i++]); })); return total; };
const snap = (await st.getProject(code)).function_cards_snapshot_id; const F = '[entry_id, path, name, start_line, end_line, span_start, span_end, content_hash, clone, text]';
const [info] = await db.query('INFO FOR TABLE code_card').collect(); console.log(Object.values(info.indexes).join('\n'));
const [ids] = await db.query('SELECT VALUE id FROM code_card WHERE project_id = $p AND snapshot_id = $s', { p: code, s: snap }).collect(); console.log('cards', ids.length, String(ids[0].id).slice(0, 90), 'other ids', ids.filter(i => !String(i.id).startsWith(snap + '_')).length);
await time('ids', async () => (await db.query('SELECT VALUE id FROM code_card WHERE project_id = $p AND snapshot_id = $s', { p: code, s: snap }).collect())[0].length);
await time('one read', async () => (await db.query(`SELECT VALUE ${F} FROM code_card WHERE project_id = $p AND snapshot_id = $s`, { p: code, s: snap }).collect())[0].length);
for (const [size, n] of [[1000, 4], [500, 8], [2000, 4]]) await time(`by id ${size}x${n}`, () => par(Array.from({ length: Math.ceil(ids.length / size) }, (_, i) => ids.slice(i * size, i * size + size)), n, async part => (await db.query(`SELECT VALUE ${F} FROM $ids`, { ids: part }).collect())[0].length));
const [m] = await db.query("SELECT embedding_model, count() AS n FROM retrieval_vector WHERE project_id = $p AND source_family = 'document' GROUP BY embedding_model", { p: vec }).collect(); const model = m.sort((a, b) => b.n - a.n)[0].embedding_model; let vids;
await time('vector list', async () => { [vids] = await db.query("SELECT VALUE id FROM retrieval_vector WHERE project_id = $p AND embedding_model = $m AND source_family = 'document'", { p: vec, m: model }).collect(); return vids.length; });
for (const [size, n] of [[1000, 1], [1000, 4], [500, 8], [2000, 4]]) await time(`vectors ${size}x${n}`, () => par(Array.from({ length: Math.ceil(vids.length / size) }, (_, i) => vids.slice(i * size, i * size + size)), n, async part => (await db.query('SELECT VALUE [id, content_hash, source_id, embedding] FROM $ids WHERE id != NONE', { ids: part }).collect())[0].length));
await s.close(); process.exit(0);
