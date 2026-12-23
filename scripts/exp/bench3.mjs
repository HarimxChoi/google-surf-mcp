// Test copy only: compares chunk keyword query forms for one project.
import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
const P = 'project-a';
const [mem] = await q(db, `SELECT document_id, active_chunk_set_id FROM project_document WHERE project_id = $p AND state = 'lexical_active'`, { p: P });
const am = Object.fromEntries(mem.map(r => [r.document_id, r])); const ids = mem.map(r => r.document_id);
const sets = mem.map(r => r.active_chunk_set_id).filter(Boolean);
for (const term of process.argv.slice(3)) {
  const out = { term };
  const time = async (k, sql, v) => { const s = Date.now(); const [r] = await q(db, sql, v); out[k] = `${Date.now() - s}ms/${r.length}:${r.slice(0, 3).map(x => x.document_id.slice(0, 6)).join(',')}`; };
  await time('current', `SELECT document_id, chunk_index, search::score(0) AS score FROM chunk WHERE text @0@ $q AND document_id IN $ids AND chunk_set_id = $am[document_id].active_chunk_set_id ORDER BY score DESC, document_id ASC, chunk_index ASC LIMIT 80`, { q: term, ids, am });
  await time('no_in', `SELECT document_id, chunk_index, search::score(0) AS score FROM chunk WHERE text @0@ $q AND chunk_set_id = $am[document_id].active_chunk_set_id ORDER BY score DESC, document_id ASC, chunk_index ASC LIMIT 80`, { q: term, am });
  await time('set_in', `SELECT document_id, chunk_index, search::score(0) AS score FROM chunk WHERE text @0@ $q AND chunk_set_id IN $sets ORDER BY score DESC, document_id ASC, chunk_index ASC LIMIT 80`, { q: term, sets: new Set(sets) });
  const s = Date.now(); const [all] = await q(db, `SELECT document_id, chunk_index, chunk_set_id, search::score(0) AS score FROM chunk WHERE text @0@ $q`, { q: term });
  const kept = all.filter(r => am[r.document_id] && am[r.document_id].active_chunk_set_id === r.chunk_set_id).sort((a, b) => b.score - a.score || a.document_id.localeCompare(b.document_id) || a.chunk_index - b.chunk_index).slice(0, 80);
  out.js_filter = `${Date.now() - s}ms/${kept.length}:${kept.slice(0, 3).map(x => x.document_id.slice(0, 6)).join(',')}`;
  console.log(JSON.stringify(out));
}
clearInterval(keepAlive); process.exit(0);
