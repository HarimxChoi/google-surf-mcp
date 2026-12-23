// For each benchmark item, checks which search index holds its gold record; then estimates logical bytes per table.
// usage: node coverage.mjs <store-root> <items.jsonl>
import { readFileSync } from 'node:fs';
import { keepAlive, openStore, q } from './db.mjs';

const [root, itemsPath] = process.argv.slice(2);
const items = readFileSync(itemsPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const db = await openStore(root);

const [graphRows] = await q(db, 'SELECT project_id, node_id, kind FROM graph_search_node');
const graphIds = graphRows.map(row => `${row.project_id}\u0000${row.node_id}`);
const inGraph = (project, gold) => gold.some(value => {
  const keys = [value];
  if (/^[0-9a-f]{32}$/.test(value)) keys.push(value.slice(0, 8));
  return graphIds.some(id => id.startsWith(`${project}\u0000`) && keys.some(key => id.includes(key)));
});

const coverage = {};
for (const item of items) {
  const gold = item.gold.filter(value => !value.startsWith('http'));
  const vars = { p: item.project_id, g: gold };
  const [[vec]] = await q(db, 'SELECT count() AS n FROM retrieval_vector WHERE project_id = $p AND source_id IN $g GROUP ALL', vars);
  const [[ritem]] = await q(db, 'SELECT count() AS n FROM retrieval_item WHERE project_id = $p AND source_id IN $g GROUP ALL', vars);
  const [[exact]] = await q(db, 'SELECT count() AS n FROM retrieval_exact WHERE project_id = $p AND source_id IN $g GROUP ALL', vars);
  const [[chunk]] = await q(db, 'SELECT count() AS n FROM chunk WHERE document_id IN $g GROUP ALL', vars);
  const row = {
    vector: (vec?.n ?? 0) > 0, item: (ritem?.n ?? 0) > 0, exact: (exact?.n ?? 0) > 0,
    chunk: (chunk?.n ?? 0) > 0, graph: inGraph(item.project_id, gold),
  };
  row.none = !Object.values(row).some(Boolean);
  const bucket = coverage[item.stratum] ??= { n: 0 };
  bucket.n++;
  for (const [key, value] of Object.entries(row)) if (value) bucket[key] = (bucket[key] ?? 0) + 1;
}
console.log(JSON.stringify({ coverage }, null, 1));

const tables = ['code_symbol', 'code_relation', 'retrieval_exact', 'project_source_entry', 'project_source_change', 'source_body',
  'retrieval_vector', 'chunk', 'retrieval_item', 'catalog_revision', 'catalog_event', 'catalog_asset', 'operation_receipt',
  'artifact_record', 'artifact_location_observation', 'knowledge_job', 'graph_search_node', 'project_document', 'content_blob'];
const sizes = [];
for (const table of tables) {
  const [[count]] = await q(db, `SELECT count() AS n FROM ${table} GROUP ALL`);
  const [sample] = await q(db, `SELECT * FROM ${table} LIMIT 400`);
  const avg = sample.length ? sample.reduce((sum, row) => sum + JSON.stringify(row, (k, v) => typeof v === 'bigint' ? Number(v) : v).length, 0) / sample.length : 0;
  sizes.push({ table, rows: count?.n ?? 0, avg_json_bytes: Math.round(avg), est_mb: Math.round((count?.n ?? 0) * avg / 1e6) });
}
sizes.sort((a, b) => b.est_mb - a.est_mb);
console.log(JSON.stringify({ sizes }, null, 1));
await db.close();
clearInterval(keepAlive);
process.exit(0);
