// Test copies only: times each query of the vector check, with bytes read. usage: node relabelprofile.mjs <root>
import { execFileSync } from 'node:child_process';
import { ResearchStore } from '../../build/research/store.js';
const root = process.argv[2]; if (/google-surf-mcp[\\/]research/.test(root)) throw new Error('refusing the live store');
process.env.SURREAL_ROCKSDB_ENABLE_BLOB_GC = 'false';
setInterval(() => {}, 1000);
const store = new ResearchStore(root, undefined, Infinity, undefined, undefined, undefined, 600_000), db = await store.open();
const io = () => Number(execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}').ReadTransferCount`]).toString()) / 1e6;
let last = io(); const end = Date.now() + 70_000;
async function time(name, work) { const at = Date.now(), r = await work(), ms = Date.now() - at, now = io();
  console.log(name, ms, 'ms', Math.round(now - last), 'MB', Array.isArray(r) ? r.length : ''); last = now; return r; }
const q = async (sql, v) => (await db.query(sql, v).collect())[0];
const models = await time('models', () => q('SELECT embedding_model, count() AS n FROM retrieval_vector GROUP BY embedding_model'));
console.log(JSON.stringify(models)); const old = models.map(m => m.embedding_model).filter(Boolean).sort((a, b) => a.length - b.length)[0];
const groups = (await time('groups', () => q('SELECT project_id, source_family, count() AS n FROM retrieval_vector WHERE embedding_model = $old GROUP BY project_id, source_family', { old }))).sort((a, b) => a.n - b.n);
console.log(groups.map((g, i) => `${i}:${g.source_family}:${g.n}`).join(' '));
for (const [i, g] of groups.entries()) { if (Date.now() > end) break; const p = g.project_id;
  const has = (await store.listRetrievalItemStates(p, g.source_family)).length; if (!has) { console.log(i, 'skipped'); continue; }
  if (g.source_family === 'document') await time(`${i} chunks`, () => store.listProjectDocumentChunks(p)); else await time(`${i} bodies`, () => store.listProjectSourceBodies(p));
  const states = await time(`${i} states`, () => store.listRetrievalItemStates(p, g.source_family));
  const wanted = states.slice(0, 12).map(s => s.item_id);
  await time(`${i} vectors`, () => q('SELECT item_id, embedding FROM retrieval_vector WHERE project_id = $p AND embedding_model = $old AND item_id IN $wanted', { p, old, wanted })); }
process.exit(0);
