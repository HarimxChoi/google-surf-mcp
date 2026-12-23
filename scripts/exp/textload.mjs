// Document text index: time in the database against time in word splitting, for several page sizes and parallel reads. usage: textload.mjs <root> <project>
import { ResearchService } from '../../build/research/service.js'; import { WordIndex } from '../../build/research/anyWords.js';
const [root, project] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, fastSearch: true }); s.recoveredDirtyProjects = true; await s.listProjects(); const si = s.maintenanceStore().searchIndexes, db = await si.open();
const time = async (name, f) => { const t = performance.now(), r = await f(); console.log(name, Math.round(performance.now() - t), 'ms'); return r; };
const [list] = await time('list', () => db.query("SELECT document_id, active_chunk_set_id FROM project_document WHERE project_id = $p AND state = 'lexical_active'", { p: project }).collect());
const members = list.map(r => [r.document_id, r.active_chunk_set_id ?? '']); console.log('documents', members.length);
const cur = await time('current loadTexts', () => si.loadTexts(members)); console.log('chunks', cur.rows.length, 'chars', cur.texts.reduce((a, b) => a + b.length, 0));
await time('word index', async () => new WordIndex(cur.rows.length, r => cur.texts[r]));
const pages = async (size, par, fields) => { let next = 0, n = 0; await Promise.all(Array.from({ length: par }, async () => { while (next < members.length) { const from = next; next += size; const b = {}, st = members.slice(from, from + size).map(([d, c], i) => { b[`d${i}`] = d; if (c) b[`s${i}`] = c; return `SELECT VALUE ${fields} FROM chunk WHERE document_id = $d${i} AND chunk_set_id = ${c ? `$s${i}` : 'NONE'}`; }); n += (await db.query(st.join(';'), b).collect()).flat().length; } })); return n; };
await time('arrays 200x1', () => pages(200, 1, '[id, document_id, chunk_index, text]')); await time('arrays 200x4', () => pages(200, 4, '[id, document_id, chunk_index, text]')); await time('ids only 200x4', () => pages(200, 4, 'chunk_index')); await time('arrays 50x8', () => pages(50, 8, '[id, document_id, chunk_index, text]'));
const [ex] = await db.query("SELECT id, document_id, chunk_index, text FROM chunk WHERE document_id = $d AND chunk_set_id = $s EXPLAIN", { d: members.at(-1)[0], s: members.at(-1)[1] }).collect(); console.log(JSON.stringify(ex).slice(0, 500)); const [info] = await db.query('INFO FOR TABLE chunk').collect(); console.log(Object.values(info.indexes).join('\n'));
await s.close(); process.exit(0);
