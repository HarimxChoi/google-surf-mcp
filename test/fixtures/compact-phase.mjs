// One phase of the compact test per process: the embedded engine cannot open a store twice in one process.
// usage: node compact-phase.mjs <phase> <root> [stage]
import { createHash } from 'node:crypto';
import { RecordId, Table } from 'surrealdb';
import { embeddingIndexKey } from '../../build/research/dense.js';
import { ResearchService } from '../../build/research/service.js';
import { compactStore, runCompactStage } from '../../build/research/storeCompact.js';

// Deterministic 384-value vectors; `shift` stands for a different encoder.
function provider(shift = 0) {
  const embed = text => {
    const vector = Array.from({ length: 384 }, () => 0);
    for (const word of text.toLowerCase().split(/\W+/).filter(Boolean)) {
      vector[(createHash('md5').update(word).digest().readUInt32LE(0) + shift) % 384] += 1;
    }
    const norm = Math.hypot(...vector) || 1;
    return vector.map(value => value / norm);
  };
  return {
    enabled: () => true, modelId: () => 'fixture@1', dimensions: () => 384,
    fingerprint: () => ({ revision: '1', normalization: 'l2', quantization: 'none' }),
    embedQuery: async text => embed(text), embedPassages: async texts => texts.map(embed),
  };
}

const PAGES = [
  ['cedar', 'Cedar native context is 8192 tokens and the extended context is 32768 tokens.'],
  ['maple', 'Maple stores calibration statistics for every quantized attention layer.'],
  ['birch', 'Birch reports the kernel latency of the compressed matrix product.'],
];

// A store with the faults compact repairs: an unlinked page, old vector labels, old graph rows, old code rows, a long job list,
// a fact recorded three times, a record that was never indexed.
async function seed(root) {
  // Seeded without fast search, so that the store holds the old database indexes.
  const service = new ResearchService({ enabled: true, root, embeddingProvider: provider(), fastSearch: false });
  await service.createProject('Trees', 'trees');
  for (const [name, content] of PAGES) {
    await service.capture({ tool: 'extract', project_id: 'trees', payload: {
      title: `${name} report`, url: `https://example.com/${name}`, content, extraction_quality: 'full_text' } });
    // A page saved while the one before is being indexed ends that index job as superseded, and the job counts below would vary.
    await service.waitForIdle();
  }
  await service.recordAssertion({ project_id: 'trees', subject: 'Cedar', predicate: 'mentions', value: 'context window', source: 'explicit' });
  const cedar = (await service.maintenanceStore().listProjectDocuments('trees', false)).find(row => row.title.startsWith('cedar')).document_id, repeated = [];
  for (const locator of ['title', 'title', 'body']) {
    const evidence = await service.recordEvidence({ project_id: 'trees', source_type: 'document', source_id: cedar, locator });
    repeated.push((await service.recordAssertion({ project_id: 'trees', subject: 'Cedar', predicate: 'height', value: 40, source: 'sidecar', evidence_ids: [evidence.evidence_id] })).assertion_id);
    await new Promise(done => setTimeout(done, 5));
  }
  // The same words with another value are another fact.
  await service.recordAssertion({ project_id: 'trees', subject: 'Cedar', predicate: 'height', value: 41, source: 'sidecar' });
  await service.writeCatalogRecord({ project_id: 'trees', kind: 'method', operation: 'create', asset_id: 'pruning', idempotency_key: 'pruning', expected_revision: 0,
    body: 'Prune the orchard in february.', fields: { title: 'pruning calendar' } });
  await service.waitForIdle();
  await service.materializeGraph(['trees']);
  await service.waitForIdle();
  const db = await service.maintenanceStore().open();
  const pageId = (await service.maintenanceStore().listProjectDocuments('trees', false)).find(row => row.title.startsWith('cedar')).document_id;
  await db.query('UPDATE project_document SET active_chunk_set_id = NONE WHERE document_id = $id', { id: pageId }).collect();
  await db.query(`DELETE chunk WHERE text CONTAINS 'orchard'; DELETE project_document WHERE string::starts_with(document_id, 'catalog-');
    DELETE retrieval_item WHERE string::starts_with(source_id, 'catalog-'); DELETE retrieval_vector WHERE string::starts_with(source_id, 'catalog-');
    UPDATE knowledge_job SET status = 'failed', error = 'interrupted' WHERE schema_version = 'catalog-record-v1'`).collect();
  await db.query("UPDATE retrieval_vector SET embedding_model = 'fixture@1'; UPDATE retrieval_item SET embedding_model = 'fixture@1';").collect();
  await db.insert(new Table('graph_search_node'), Array.from({ length: 40 }, (_, index) => ({
    id: new RecordId('graph_search_node', `old-${index}`), projection_id: 'old-graph', project_id: index % 2 ? 'trees' : 'gone',
    node_id: `old-${index}`, kind: 'document', index_version: 'catalog-v2', text: `obsolete row ${index}`,
  })));
  await db.query("UPDATE project:trees SET active_code_snapshot_id = 'now'").collect();
  await db.insert(new Table('code_symbol'), ['now', 'past'].map(snapshot => ({ id: new RecordId('code_symbol', `${snapshot}_run`),
    project_id: 'trees', snapshot_id: snapshot, symbol_id: 'run', name: 'run', source_entry_id: 'entry', start_line: 1 })));
  const sources = Array.from({ length: 300 }, (_, index) => `source-${index % 250}`);
  const now = new Date().toISOString();
  await service.maintenanceStore().putKnowledgeJob({ job_id: 'long-job', job_key: 'long-job', project_id: 'trees', kind: 'rebuild', status: 'done',
    source_hash: 'h', schema_version: 'v', algorithm_version: 'v', affected_source_ids: sources, attempts: 1, created_at: now, updated_at: now });
  await service.close();
  return { sources, pageId, repeated };
}


const [phase, root, stage] = process.argv.slice(2);
const keepAlive = setInterval(() => {}, 1_000);
const options = { enabled: true, root, embeddingProvider: provider(phase === 'compact-other-encoder' ? 7 : 0), fastSearch: phase !== 'check-database' };

async function check() {
  const service = new ResearchService(options), store = service.maintenanceStore(), db = await store.open();
  // Look at the store as it is: a normal start moves old vector labels by itself.
  service.recoveredDirtyProjects = true;
  const vector = await provider().embedQuery('kernel latency compressed matrix');
  const batch = await service.searchBatch('trees', 'unrelated calibration statistics attention', [], 5);
  const [rows] = await db.query('SELECT node_id FROM graph_search_node').collect();
  const out = {
    compacted: store.compacted,
    keyword: (await store.searchProjectBm25('trees', 'extended context', 5)).map(row => row.document_id),
    vector: await store.searchProjectVector('trees', embeddingIndexKey(provider()), vector, 3).then(hits => hits.map(row => row.title), error => String(error)),
    partial: batch.results.map(row => row.title), degraded: batch.degraded_lanes,
    old_graph_rows: rows.filter(row => row.node_id.startsWith('old-')).length,
    indexes: (await db.query('INFO FOR TABLE chunk; INFO FOR TABLE source_body; INFO FOR TABLE graph_search_node; INFO FOR TABLE retrieval_vector').collect())
      .flatMap(info => Object.values(info.indexes)).filter(text => /FULLTEXT|HNSW/.test(text)).length,
    graph: await service.exportGraphProjection(['trees']),
    heights: (await store.listAssertions('trees')).filter(row => row.predicate === 'height').sort((a, b) => a.value - b.value),
    evidence: (await store.listEvidence('trees')).map(row => row.locator).sort(),
    record: (await store.searchProjectBm25('trees', 'orchard february', 5)).map(row => row.title),
    record_jobs: (await db.query("SELECT VALUE status FROM knowledge_job WHERE schema_version = 'catalog-record-v1'").collect())[0],
    fast: (await service.searchBatch('trees', 'orchard february', [], 3)).results.map(row => row.title),
    status: await service.jobStatus('trees', 'long-job'), page: await service.jobSources('trees', 'long-job', 240, 100),
  };
  if (store.compacted) out.requeued = await service.transitionKnowledgeJob({ project_id: 'trees', job_id: 'long-job', status: 'cancelled' })
    .catch(() => service.transitionKnowledgeJob({ project_id: 'trees', job_id: 'long-job', status: 'queued' }));
  await service.close();
  return out;
}

// Without fast search a compacted store builds the database indexes again in the background.
async function checkDatabase() {
  const service = new ResearchService(options), store = service.maintenanceStore(), db = await store.open();
  service.recoveredDirtyProjects = true;
  for (const [table, name] of [['chunk', 'chunk_text'], ['source_body', 'source_body_text'], ['graph_search_node', 'graph_search_text'], ['retrieval_vector', 'retrieval_vector_embedding']]) {
    while (((await db.query(`INFO FOR INDEX ${name} ON TABLE ${table}`).collect())[0].building?.status ?? 'ready') !== 'ready') await new Promise(done => setTimeout(done, 50));
  }
  const out = { keyword: (await store.searchProjectBm25('trees', 'orchard february', 5)).map(row => row.title),
    search: (await service.searchBatch('trees', 'calibration statistics attention', [], 3)).results.map(row => row.title) };
  await service.close();
  return out;
}

const result = phase === 'seed' ? await seed(root) : phase === 'check' ? await check() : phase === 'check-database' ? await checkDatabase()
  : phase.startsWith('compact') && stage ? await runCompactStage(options, console.error)
  : await compactStore(options, { stageCommand: [process.argv[1], phase, root, 'stage'] });
clearInterval(keepAlive);
process.stdout.write(JSON.stringify(result), () => process.exit(0));
