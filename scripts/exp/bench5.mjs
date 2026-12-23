// Test copy only: candidate rewrites of the three slow search queries, with result equality.
import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
const P = process.argv[3] ?? 'project-a';
const ref = {};
const t = async (group, label, sql, vars, key) => {
  try {
    let ms = []; let rows;
    for (let i = 0; i < 2; i++) { const s = Date.now(); rows = (await q(db, sql, vars))[0]; ms.push(Date.now() - s); }
    const k = JSON.stringify(rows.map(key)); ref[group] ??= k;
    console.log(group, label, ms.join('/'), 'ms rows', rows.length, k === ref[group] ? 'same' : 'DIFFERENT');
    return rows;
  } catch (e) { console.log(group, label, 'ERR', String(e).slice(0, 160)); }
};
const jk = r => r.job_key ?? r.job_id;
await t('job', 'current', `SELECT * OMIT id FROM knowledge_job WHERE project_id = $p AND kind = 'graph_projection' ORDER BY updated_at DESC LIMIT 1`, { p: P }, jk);
await t('job', 'light', `SELECT job_id, job_key, algorithm_version, result_digest, updated_at FROM knowledge_job WHERE project_id = $p AND kind = 'graph_projection' ORDER BY updated_at DESC LIMIT 1`, { p: P }, jk);
for (const term of ['quantization', 'GPTQ', 'CUDA device']) {
  const g = `src:${term}`, k = r => r.content_hash;
  const rows = await t(g, 'current', `SELECT content_hash, search::score(0) AS score FROM source_body WHERE text @0@ $q AND ($u OR content_hash IN $h) ORDER BY score DESC, content_hash ASC LIMIT 400`, { q: term, u: true, h: [] }, k);
  await t(g, 'no_scope', `SELECT content_hash, search::score(0) AS score FROM source_body WHERE text @0@ $q ORDER BY score DESC, content_hash ASC LIMIT 400`, { q: term }, k);
  await t(g, 'by_id', `SELECT record::id(id) AS content_hash, search::score(0) AS score FROM source_body WHERE text @0@ $q ORDER BY score DESC, content_hash ASC LIMIT 400`, { q: term }, k);
  const h = rows.map(k), e = `entry:${term}`, ek = r => r.entry_id;
  await t(e, 'current', `SELECT entry_id, root, path, content_hash, role, source_map_id FROM project_source_entry WHERE project_id = $p AND active = true AND searchable = true AND content_hash IN $h AND ($u OR entry_id IN $s) ORDER BY path ASC`, { p: P, h, u: true, s: [] }, ek);
  await t(e, 'hash_index', `SELECT entry_id, root, path, content_hash, role, source_map_id FROM project_source_entry WITH INDEX source_entry_hash WHERE content_hash IN $h AND project_id = $p AND active = true AND searchable = true ORDER BY path ASC`, { p: P, h }, ek);
}
clearInterval(keepAlive); process.exit(0);
