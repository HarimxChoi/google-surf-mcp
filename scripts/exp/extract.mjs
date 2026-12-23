// Copies the test projects and the global records they reference into a fresh store.
// usage: node --max-old-space-size=8192 extract.mjs <source-root> <dest-root>
import { writeFile } from 'node:fs/promises';
import { RecordId, Table } from 'surrealdb';
import { keepAlive, openStore, q, WQ } from './db.mjs';

const [src, dst] = process.argv.slice(2);
const from = await openStore(src);
const to = await openStore(dst);
const counts = {};
const sets = {};
const add = (name, values) => {
  sets[name] ??= new Set();
  for (const value of values) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined && item !== null && item !== '') sets[name].add(String(item));
    }
  }
};

async function safe(table, run) {
  try { await run(); } catch (error) {
    if (error?.kind === 'NotFound') console.error(`${table}: missing in source`); else throw error;
  }
}

async function write(table, rows) {
  for (let i = 0; i < rows.length; i += 1000) await to.insert(new Table(table), rows.slice(i, i + 1000));
  counts[table] = (counts[table] ?? 0) + rows.length;
}

async function byProject(table, collect = {}) {
  const started = Date.now();
  let total = 0;
  for (const project of WQ) {
    const [rows] = await q(from, 'SELECT * FROM type::table($t) WHERE project_id = $p', { t: table, p: project });
    for (const [name, field] of Object.entries(collect)) add(name, rows.map(row => row[field]));
    await write(table, rows);
    total += rows.length;
  }
  console.error(`${table}: ${total} (${Date.now() - started} ms)`);
}

async function byIds(table, ids, collect = {}) {
  const started = Date.now();
  let total = 0;
  const list = [...ids];
  for (let i = 0; i < list.length; i += 2000) {
    const [rows] = await q(from, 'SELECT * FROM $ids', { ids: list.slice(i, i + 2000).map(id => new RecordId(table, id)) });
    const found = rows.filter(Boolean);
    for (const [name, field] of Object.entries(collect)) add(name, found.map(row => row[field]));
    await write(table, found);
    total += found.length;
  }
  console.error(`${table}: ${total} of ${list.length} ids (${Date.now() - started} ms)`);
}

async function byField(table, field, values, collect = {}) {
  const started = Date.now();
  let total = 0;
  const list = [...values];
  for (let i = 0; i < list.length; i += 2000) {
    const [rows] = await q(from, `SELECT * FROM type::table($t) WHERE ${field} IN $v`, { t: table, v: list.slice(i, i + 2000) });
    for (const [name, key] of Object.entries(collect)) add(name, rows.map(row => row[key]));
    await write(table, rows);
    total += rows.length;
  }
  console.error(`${table}: ${total} (${Date.now() - started} ms)`);
}

const [projects] = await q(from, 'SELECT * FROM project WHERE project_id IN $p', { p: WQ });
await write('project', projects);
const active = projects.map(row => row.active_graph_projection_id).filter(Boolean);
console.error(`project: ${projects.length}, active projections ${active.length}`);

const scoped = {
  artifact_location_observation: {}, artifact_record: {}, assertion: {}, catalog_alias: {},
  catalog_asset: {}, catalog_event: {},
  catalog_revision: { blobs: 'body_blob_id', manifests: 'artifact_manifest_id' },
  code_relation: {}, code_symbol: {}, decision: {}, entity: {}, entity_alias: {}, evidence: {},
  experiment_run: {}, intent_revision: {}, knowledge_job: {}, memory_session: {},
  metadata_observation: {}, ontology_term: {}, operation_receipt: {}, plan_revision: {},
  project_document: { documents: 'document_id' },
  project_source_change: {}, project_source_entry: { hashes: 'content_hash' }, project_source_snapshot: {},
  retrieval_exact: { hashes: 'content_hash' }, retrieval_generation: {},
  retrieval_item: { hashes: 'content_hash', embeddings: 'embedding_hash' },
  retrieval_vector: { hashes: 'content_hash' }, search_event: {}, knowledge_write_receipt: {},
};
for (const [table, collect] of Object.entries(scoped)) await safe(table, () => byProject(table, collect));

const [projections] = await q(from, 'SELECT * FROM $ids', { ids: active.map(id => new RecordId('graph_projection', id)) });
await write('graph_projection', projections.filter(Boolean));
console.error(`graph_projection: ${projections.filter(Boolean).length}`);

await safe('document', () => byIds('document', sets.documents ?? [], { hashes: 'content_hash' }));
await safe('chunk', () => byField('chunk', 'document_id', sets.documents ?? [], { hashes: 'content_hash' }));
await safe('source_body', () => byIds('source_body', sets.hashes ?? []));
await safe('content_blob', () => byField('content_blob', 'blob_id', sets.blobs ?? []));
await safe('content_blob_chunk', () => byField('content_blob_chunk', 'blob_id', sets.blobs ?? []));
await safe('artifact_manifest', () => byField('artifact_manifest', 'manifest_id', sets.manifests ?? []));
await safe('embedding_cache', () => byIds('embedding_cache', sets.embeddings ?? []));

await writeFile(`${dst}/extract-counts.json`, JSON.stringify({
  counts, sets: Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, v.size])), active_projections: active,
}, null, 1));
await from.close();
await to.close();
console.log(JSON.stringify(counts));
clearInterval(keepAlive);
