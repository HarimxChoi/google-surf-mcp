// Test copy only: times the individual SQL steps of the keyword and vector lanes.
import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
const P = 'project-a', Q = process.argv[3] ?? 'GPTQ reference code repository for compressing OPT and BLOOM';
const t = async (label, sql, vars) => { const s = Date.now(); const r = await q(db, sql, vars); const rows = r.at(-1); console.log(label, Date.now() - s, 'ms', Array.isArray(rows) ? rows.length : JSON.stringify(rows).slice(0, 80)); return rows; };
const mem = await t('memberships', `SELECT document_id, active_chunk_set_id FROM project_document WHERE project_id = $p AND state = 'lexical_active'`, { p: P });
const am = Object.fromEntries(mem.map(r => [r.document_id, r]));
const ids = mem.map(r => r.document_id);
await t('ft_only_count', `SELECT count() FROM chunk WHERE text @0@ $q GROUP ALL`, { q: Q });
await t('ft_with_IN', `SELECT document_id, chunk_index, search::score(0) AS score FROM chunk WHERE text @0@ $q AND document_id IN $ids AND chunk_set_id = $am[document_id].active_chunk_set_id ORDER BY score DESC LIMIT 80`, { q: Q, ids, am });
await t('ft_no_IN', `SELECT document_id, chunk_index, search::score(0) AS score FROM chunk WHERE text @0@ $q AND chunk_set_id = $am[document_id].active_chunk_set_id ORDER BY score DESC LIMIT 80`, { q: Q, am });
await t('ft_or_no_IN', `SELECT document_id, chunk_index, search::score(0) AS score FROM chunk WHERE text @0,OR@ $q AND chunk_set_id = $am[document_id].active_chunk_set_id ORDER BY score DESC LIMIT 80`, { q: Q, am });
const emb = Array.from({ length: 384 }, (_, i) => Math.sin(i + 1));
await t('vec_scope_fetch', `SELECT item_id, embedding FROM retrieval_vector WHERE project_id = $p LIMIT 1025`, { p: P });
await t('vec_count', `SELECT count() FROM retrieval_vector WHERE project_id = $p GROUP ALL`, { p: P });
await t('vec_knn40', `SELECT item_id, vector::distance::knn() AS d FROM retrieval_vector WHERE project_id = $p AND embedding <|40, 40|> $e ORDER BY d LIMIT 40`, { p: P, e: emb });
await t('vec_knn_noP', `SELECT item_id, project_id, vector::distance::knn() AS d FROM retrieval_vector WHERE embedding <|160, 64|> $e ORDER BY d LIMIT 160`, { e: emb });
await t('src_ranks', `SELECT id, search::score(0) AS s FROM source_body WHERE text @0@ $q ORDER BY s DESC LIMIT 500`, { q: Q });
clearInterval(keepAlive); process.exit(0);
