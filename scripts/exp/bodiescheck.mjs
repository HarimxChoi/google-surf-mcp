// Test copies only: fingerprint of the source bodies of each project. usage: node bodiescheck.mjs <build-dir> <root> <max projects>
import { createHash } from 'node:crypto'; import { pathToFileURL } from 'node:url'; import { resolve } from 'node:path';
const [build, root, max] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/.test(root)) throw new Error('refusing the live store');
setInterval(() => {}, 1000);
const { ResearchStore } = await import(pathToFileURL(resolve(build, 'research/store.js')).href);
const store = new ResearchStore(root), db = await store.open();
const rows = (await db.query('SELECT project_id, count() AS n FROM project_source_entry WHERE active = true AND searchable = true GROUP BY project_id').collect())[0].sort((a, b) => a.n - b.n).slice(0, Number(max));
for (const { project_id, n } of rows) { const at = Date.now(), r = await store.listProjectSourceBodies(project_id);
  console.log(n, r.length, createHash('sha256').update(JSON.stringify(r)).digest('hex').slice(0, 16), `${Date.now() - at} ms`); }
process.exit(0);
