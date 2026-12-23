// Test copy only: per-hash equality lookups for source entries, and an ordered index for the latest job.
import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
const P = 'project-a';
const run = async (label, sql, vars) => { const ms = []; let r; for (let i = 0; i < 3; i++) { const s = Date.now(); r = (await q(db, sql, vars)).at(-1); ms.push(Date.now() - s); } console.log(label, ms.join('/'), 'ms', Array.isArray(r) ? r.length : ''); return r; };
const h = (await run('ranks', `SELECT content_hash, search::score(0) AS score FROM source_body WHERE text @0@ $q ORDER BY score DESC, content_hash ASC LIMIT 400`, { q: 'CUDA device' })).map(r => r.content_hash);
for (const n of [40, 400]) {
  const rows = await run(`eq_map_${n}`, `RETURN $h.map(|$x| (SELECT entry_id, root, path, content_hash, role, source_map_id, project_id, active, searchable FROM project_source_entry WHERE content_hash = $x))`, { h: h.slice(0, n) });
  const flat = rows.flat().filter(r => r.project_id === P && r.active === true && r.searchable === true);
  console.log('  entries', flat.length, 'distinct hashes', new Set(flat.map(r => r.content_hash)).size);
}
const s = Date.now();
await q(db, 'DEFINE INDEX IF NOT EXISTS job_latest ON TABLE knowledge_job FIELDS project_id, kind, updated_at');
console.log('define job_latest', Date.now() - s, 'ms');
const jobSql = `SELECT * OMIT id FROM knowledge_job WHERE project_id = $p AND kind = 'graph_projection' ORDER BY updated_at DESC LIMIT 1`;
const j = await run('job_indexed', jobSql, { p: P }); console.log('  ', j[0]?.job_id, j[0]?.updated_at);
console.log('  explain', JSON.stringify((await q(db, jobSql + ' EXPLAIN', { p: P })).at(-1)).slice(0, 500));
clearInterval(keepAlive); process.exit(0);
