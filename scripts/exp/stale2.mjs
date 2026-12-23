// Test copies only: duplicates among entities, documents and records; records that are not indexed; what refers to evidence. usage: node stale2.mjs <root>
import { createHash } from 'node:crypto';
import { ResearchStore } from '../../build/research/store.js';
const [root] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing the live store');
setInterval(() => {}, 1000);
const db = await new ResearchStore(root, undefined, Infinity, undefined, undefined, undefined, 3_600_000).open();
const q = async (text, v) => (await db.query(text, v).collect())[0];
const dups = (rows, key) => { const m = new Map(); for (const r of rows) { const k = key(r); m.set(k, (m.get(k) ?? 0) + 1); } return rows.length - m.size; };
const ent = await q('SELECT * OMIT id FROM entity'); console.log('entity', ent.length, 'same project, type, name', dups(ent, r => [r.project_id, r.entity_type ?? r.kind, r.normalized_name].join('\0')), 'sample', JSON.stringify(ent[0]).slice(0, 400));
const al = await q('SELECT * OMIT id FROM entity_alias'); console.log('alias', al.length, 'dup', dups(al, r => [r.project_id, r.entity_id, r.normalized_alias, r.source, r.status].join('\0')));
const docs = await q('SELECT record::id(id) AS id, canonical_url, content_hash, title FROM document'); console.log('documents', docs.length, 'same url', dups(docs.filter(d => d.canonical_url), d => d.canonical_url), 'same content', dups(docs.filter(d => d.content_hash), d => d.content_hash + d.title));
const ot = await q('SELECT * OMIT id FROM ontology_term'); console.log('ontology', ot.length, 'dup', dups(ot, r => [r.project_id, r.kind, r.name, r.version, r.definition].join('\0')));
const assets = await q('SELECT asset_id, project_id, kind, status, active_revision_id, current_revision, latest_revision FROM catalog_asset');
console.log('asset fields', JSON.stringify((await q('SELECT * FROM catalog_asset LIMIT 1'))[0]).slice(0, 700));
const pd = new Set((await q("SELECT VALUE [project_id, document_id] FROM project_document WHERE state = 'lexical_active'")).map(r => r.join('\0')));
const ri = await q("SELECT project_id, source_id, embedding_model FROM retrieval_item WHERE source_family = 'document'");
const inItems = new Set(ri.map(r => `${r.project_id}\0${r.source_id}`)), vec = new Set(ri.filter(r => r.embedding_model).map(r => `${r.project_id}\0${r.source_id}`));
const did = a => `${a.project_id}\0catalog-${createHash('sha256').update(a.asset_id).digest('hex').slice(0, 32)}`;
console.log('assets', assets.length, 'with text', assets.filter(a => pd.has(did(a))).length, 'in index', assets.filter(a => inItems.has(did(a))).length, 'with vector', assets.filter(a => vec.has(did(a))).length);
const all = [...pd]; console.log('active documents', all.length, 'in index', all.filter(d => inItems.has(d)).length, 'with vector', all.filter(d => vec.has(d)).length);
const ev = new Set(await q('SELECT VALUE evidence_id FROM evidence')), refs = {};
const tables = Object.keys((await q('INFO FOR DB')).tables).filter(t => !['evidence', 'source_body', 'content_blob_chunk', 'content_blob', 'chunk', 'code_symbol', 'code_relation', 'code_card', 'retrieval_vector', 'retrieval_exact', 'retrieval_item', 'embedding_cache', 'project_source_entry', 'project_source_change', 'graph_search_node', 'artifact_location_observation'].includes(t));
for (const t of tables) { const list = await q(`SELECT VALUE id FROM ${t}`); let n = 0; for (let i = 0; i < list.length; i += 500) for (const r of await q('SELECT * FROM $ids', { ids: list.slice(i, i + 500) })) if ((JSON.stringify(r).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []).some(m => ev.has(m))) n++; if (n) refs[t] = n; }
console.log('rows that name an evidence id', JSON.stringify(refs));
const pr = await q('SELECT project_id, status, active_source_snapshot_id, active_code_snapshot_id FROM project'); console.log('projects', JSON.stringify(Object.entries(Object.groupBy(pr, p => p.status ?? 'active')).map(([k, v]) => [k, v.length])), 'code behind its files', pr.filter(p => p.active_source_snapshot_id && p.active_source_snapshot_id !== p.active_code_snapshot_id).length);
process.exit(0);
