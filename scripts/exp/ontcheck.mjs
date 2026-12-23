// Runs the same ontology work with one build of the product and writes comparable results (ids and times removed).
// Test copies only. usage: node ontcheck.mjs <build-dir> <store-root> <queries.jsonl> <out.json> <code-dir>
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const [build, root, queries, out, codeDir, projectId = 'ontology-check'] = process.argv.slice(2);
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const { ResearchService } = await import(pathToFileURL(resolve(build, 'research/service.js')));
const { DEFAULT_RESEARCH_VECTOR_MODEL } = await import(pathToFileURL(resolve(build, 'research/dense.js')));
const keep = setInterval(() => {}, 1000), started = Date.now();
const service = new ResearchService({ enabled: true, root, vectorThreads: 2, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL });
const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 16);
const tally = (rows, key) => Object.fromEntries(Object.entries(rows.reduce((all, row) => ({ ...all, [row[key]]: (all[row[key]] ?? 0) + 1 }), {})).sort());
const result = { graphs: {}, times: {} };
const timed = async (name, work) => { const t = Date.now(), value = await work(); result.times[name] = Date.now() - t; console.error(name, Date.now() - t, 'ms'); return value; };
await timed('open', () => service.listProjects());

// 1. The ontology graph built from everything already stored.
const cases = readFileSync(queries, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
for (const project of [...new Set(cases.map(row => row.project_id))].sort()) {
  const graph = await timed(`graph ${project}`, () => service.exportGraphProjection([project]));
  const nodes = [...graph.nodes].sort((a, b) => a.node_id < b.node_id ? -1 : 1), edges = [...graph.edges].sort((a, b) => a.edge_id < b.edge_id ? -1 : 1);
  const summary = await service.getProjectSummary(project);
  result.graphs[project] = { nodes: nodes.length, edges: edges.length, kinds: tally(nodes, 'kind'), types: tally(edges, 'type'),
    nodes_hash: sha(nodes), node_ids_hash: sha(nodes.map(node => node.node_id)), edges_hash: sha(edges),
    entities: summary.entity_counts ?? summary.entity_count, assertions: summary.assertion_counts ?? summary.assertion_count,
    texts: Object.fromEntries(nodes.map(node => [node.node_id, sha(node)])) };
}

// 2. A new project written from scratch: every kind of ontology record, then publish and search.
const id = projectId, at = '2026-12-21T00:00:00.000Z';
await service.createProject('Ontology check', id);
const pages = [['Cedar model card', 'Cedar supports a native context of 8192 tokens and an extended context of 32768 tokens.'],
  ['Maple quantization notes', 'Maple keeps calibration statistics for each attention layer and compares W3A3 against W4A4.'],
  ['Birch kernel report', 'Birch measures the latency of the compressed matrix product on a single accelerator.']];
await timed('capture', async () => {
  for (const [title, content] of pages) await service.capture({ tool: 'extract', project_id: id, payload: {
    title, url: `https://example.com/${title.split(' ')[0].toLowerCase()}`, content, extraction_quality: 'full_text' } });
  await service.waitForIdle();
});
await service.recordOntologyTerm({ project_id: id, kind: 'relation', name: 'native_context', definition: 'Context length without extension.' });
const cedar = await service.recordEntity({ project_id: id, kind: 'model', name: 'Cedar', aliases: ['Cedar-7B'], source: 'explicit', status: 'confirmed' });
const twin = await service.recordEntity({ project_id: id, kind: 'model', name: 'Cedar base', source: 'explicit', status: 'confirmed' });
await service.recordEntity({ project_id: id, kind: 'method', name: 'Maple', source: 'explicit', status: 'confirmed' });
await service.mergeEntities({ project_id: id, target_entity_id: cedar.entity_id, source_entity_ids: [twin.entity_id], reason: 'same model' });
const fact = await service.recordAssertion({ project_id: id, subject: 'Cedar', predicate: 'native_context', value: 4096, source: 'explicit', status: 'confirmed' });
await service.recordAssertion({ project_id: id, subject: 'Maple', predicate: 'compares', object: 'Cedar', source: 'explicit', status: 'confirmed' });
await service.correctAssertion({ project_id: id, target_assertion_id: fact.assertion_id, replacement: 8192, reason: 'card says 8192' });
for (const [key, kind, fields, body] of [['m', 'method', { title: 'Rotation search' }, 'Search rotations by kernel latency.'],
  ['d', 'document', { title: 'Design note' }, 'The storage layout keeps three planes per block.']]) {
  await service.writeCatalogRecord({ project_id: id, kind, operation: 'create', idempotency_key: key, fields, body });
}
if (codeDir) await timed('code sync', async () => { await service.indexProject({ project_id: id, roots: [{ label: 'code', path: resolve(codeDir) }] }); await service.waitForIdle(); });
await service.waitForIdle();
const published = await timed('publish', () => service.materializeGraph([id]));
await service.waitForIdle();
const graph = published.projection;
const labels = new Map(graph.nodes.map(node => [node.node_id, `${node.kind}:${/^[0-9a-f-]{8,}/.test(node.label) ? '*' : node.label}`]));
result.written = { kinds: tally(graph.nodes, 'kind'), types: tally(graph.edges, 'type'),
  edges: graph.edges.map(edge => `${labels.get(edge.source)} -${edge.type}-> ${labels.get(edge.target)}`).filter(line => !/session|job/.test(line)).sort(),
  link: (await service.linkEntity(id, 'Cedar-7B')).map(row => row.canonical_name ?? row.entity?.canonical_name ?? row.name),
  aggregate: (await service.aggregateAssertions([id], { operation: 'max', predicate: 'native_context' })), };
for (const key of ['valid_at', 'recorded_as_of']) delete result.written.aggregate[key];
result.written.search = {};
for (const query of ['Cedar native context', 'calibration statistics attention layer', 'latency compressed matrix product', 'Rotation search', 'three planes per block', 'Cedar-7B']) {
  result.written.search[query] = (await service.searchBatch(id, query, [], 5)).results.map(row => row.title);
}
result.ms = Date.now() - started;
writeFileSync(out, JSON.stringify(result, null, 1));
clearInterval(keep);
await Promise.race([service.close(), new Promise(done => setTimeout(done, 60_000))]);
process.exit(0);
