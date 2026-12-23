import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { RecordId, Table, type Surreal, type SurrealTransaction } from 'surrealdb';
import { isRetryableTransactionError, isTransactionConflict } from './errors.js';
import type {
  ArtifactReference, CatalogAccessTier, CatalogAssetKind, CatalogAssetRecord, CatalogRecordReadback,
  CatalogRevisionRecord, CatalogTimelineEvent, CatalogWriteOperation, DurableWriteReceipt,
  AssertionAggregateInput, AssertionCorrectionRecord, AssertionRecord, CodeRelationRecord, CodeSymbolRecord,
  DecisionRecord, DocumentRecordReadback, EvidenceRecord,
  EntityAliasRecord, EntityOperationRecord, EntityRecord, ExperimentRunRecord,
  GraphAnalysis, GraphArtifact, GraphProjection, IntentRevisionRecord,
  KnowledgeJobRecord, KnowledgeJobStatus,
  LocalSearchHit, MemorySessionRecord, OntologyTermRecord, PlanRevisionRecord,
  ProjectDocumentChunkRecord, ProjectDocumentRecord, ProjectDocumentRole, ProjectRecord,
  ProjectSourceEntryRecord, ProjectSourceSnapshot,
  RetrievalIndexItem, ResearchSearchFilters, SearchEventRecord, SourceRecordReadback,
} from './contracts.js';
import { DEFAULT_RESEARCH_QUERY_TIMEOUT_MS } from './limits.js';
import { ASSERTION_CONTEXT_FIELDS } from './answerEvidence.js';
import { validateCatalogFields } from './catalogFields.js';
import { matchesScope } from './searchFilters.js';
import { cosineSimilarity, validateEmbeddingBatch } from './dense.js';
import { summarizeAssertionAggregate, type NumericGroup } from './aggregate.js';
import { applyEmbeddedStorageDefaults } from './resources.js';
import { RetrievalReadCache, retrievalBodyBytes } from './retrievalReadCache.js';
import { readExtractionProvenance } from '../extractionProvenance.js';
import { cleanIndexText, exp } from './expFlags.js';
import { normalizeEntityName } from './entities.js';
import { graphRevisionFields } from './graphProjection.js';
import type { JobHealth } from './jobHealth.js';
import { isCompacted } from './compactMarker.js';
import { closeAfterRequests } from './engineClose.js';
import { readJobSourceArchive, type ArchivedJobSources } from './jobSourceArchive.js';
import { bestPassage, mapLimited, PathIndex, sumWordScores } from './anyWords.js';
import { SearchIndexes } from './searchIndexes.js';
import type { FunctionCard } from './functionCards.js';
import { documentSourceRefs, readDocumentSourceMap, sliceDocumentSourceMaps,
  type DocumentSourceMap, type DocumentSourceRefs } from '../documentSourceMap.js';

const AGGREGATE_CONTEXT_FIELDS = ASSERTION_CONTEXT_FIELDS.filter(field => field !== 'source_observed_at' && field !== 'media')
  .map(field => `context.${field}`).join(', ');

const SCHEMA = `
DEFINE TABLE IF NOT EXISTS project SCHEMALESS;
DEFINE TABLE IF NOT EXISTS document_source_map SCHEMALESS;
DEFINE TABLE IF NOT EXISTS catalog_asset SCHEMALESS;
DEFINE TABLE IF NOT EXISTS catalog_revision SCHEMALESS;
DEFINE TABLE IF NOT EXISTS catalog_event SCHEMALESS;
DEFINE TABLE IF NOT EXISTS content_blob SCHEMALESS;
DEFINE TABLE IF NOT EXISTS content_blob_chunk SCHEMALESS;
DEFINE TABLE IF NOT EXISTS artifact_manifest SCHEMALESS;
DEFINE TABLE IF NOT EXISTS artifact_record SCHEMALESS;
DEFINE TABLE IF NOT EXISTS artifact_location_observation SCHEMALESS;
DEFINE TABLE IF NOT EXISTS operation_receipt SCHEMALESS;
DEFINE TABLE IF NOT EXISTS knowledge_write_receipt SCHEMALESS;
DEFINE TABLE IF NOT EXISTS catalog_migration_journal SCHEMALESS;
DEFINE TABLE IF NOT EXISTS catalog_alias SCHEMALESS;
DEFINE TABLE IF NOT EXISTS memory_session SCHEMALESS;
DEFINE TABLE IF NOT EXISTS intent_revision SCHEMALESS;
DEFINE TABLE IF NOT EXISTS plan_revision SCHEMALESS;
DEFINE TABLE IF NOT EXISTS experiment_run SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS decision SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS ontology_term SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS evidence SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS assertion SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS assertion_correction SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS entity SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS entity_alias SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS entity_operation SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS knowledge_job SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS graph_projection SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS graph_search_node SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS code_symbol SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS code_relation SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS document SCHEMALESS;
DEFINE TABLE IF NOT EXISTS project_document SCHEMALESS;
DEFINE TABLE IF NOT EXISTS chunk SCHEMALESS;
DEFINE TABLE IF NOT EXISTS search_event SCHEMALESS;
DEFINE TABLE IF NOT EXISTS metadata_observation SCHEMALESS;
DEFINE TABLE IF NOT EXISTS project_source_snapshot SCHEMALESS;
DEFINE TABLE IF NOT EXISTS project_source_entry SCHEMALESS;
DEFINE TABLE IF NOT EXISTS project_source_change SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS source_body SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS retrieval_exact SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS retrieval_vector SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS retrieval_item SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS retrieval_generation SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS embedding_cache SCHEMALESS;
DEFINE ANALYZER IF NOT EXISTS research_text TOKENIZERS blank,class,camel FILTERS lowercase;
DEFINE INDEX IF NOT EXISTS catalog_asset_project ON TABLE catalog_asset FIELDS project_id, kind;
DEFINE INDEX IF NOT EXISTS catalog_revision_asset ON TABLE catalog_revision FIELDS asset_id, revision;
DEFINE INDEX IF NOT EXISTS catalog_event_project ON TABLE catalog_event FIELDS project_id, recorded_at;
DEFINE INDEX IF NOT EXISTS artifact_manifest_hash ON TABLE artifact_manifest FIELDS manifest_id UNIQUE;
DEFINE INDEX IF NOT EXISTS artifact_record_project ON TABLE artifact_record FIELDS project_id, artifact_id;
DEFINE INDEX IF NOT EXISTS artifact_location_project ON TABLE artifact_location_observation FIELDS project_id, artifact_id;
DEFINE INDEX IF NOT EXISTS operation_idempotency ON TABLE operation_receipt FIELDS project_id, idempotency_key UNIQUE;
DEFINE INDEX IF NOT EXISTS catalog_alias_lookup ON TABLE catalog_alias FIELDS project_id, alias UNIQUE;
DEFINE INDEX IF NOT EXISTS chunk_document ON TABLE chunk FIELDS document_id, chunk_set_id;
DEFINE INDEX IF NOT EXISTS membership_project ON TABLE project_document FIELDS project_id;
DEFINE INDEX IF NOT EXISTS event_project ON TABLE search_event FIELDS project_id;
DEFINE INDEX IF NOT EXISTS plan_project ON TABLE plan_revision FIELDS project_id;
DEFINE INDEX IF NOT EXISTS experiment_project ON TABLE experiment_run FIELDS project_id;
DEFINE INDEX IF NOT EXISTS session_project ON TABLE memory_session FIELDS project_id;
DEFINE INDEX IF NOT EXISTS session_host ON TABLE memory_session FIELDS project_id, host_session_id;
DEFINE INDEX IF NOT EXISTS intent_session ON TABLE intent_revision FIELDS memory_handle;
  DEFINE INDEX IF NOT EXISTS decision_project ON TABLE decision FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS ontology_project ON TABLE ontology_term FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS evidence_project ON TABLE evidence FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS assertion_project ON TABLE assertion FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS assertion_subject ON TABLE assertion FIELDS project_id, subject;
  DEFINE INDEX IF NOT EXISTS correction_project ON TABLE assertion_correction FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS entity_project ON TABLE entity FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS entity_name ON TABLE entity FIELDS project_id, normalized_name;
  DEFINE INDEX IF NOT EXISTS alias_project ON TABLE entity_alias FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS alias_name ON TABLE entity_alias FIELDS project_id, normalized_alias;
  DEFINE INDEX IF NOT EXISTS entity_operation_project ON TABLE entity_operation FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS job_project ON TABLE knowledge_job FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS job_latest ON TABLE knowledge_job FIELDS project_id, kind, updated_at;
  DEFINE INDEX IF NOT EXISTS job_status ON TABLE knowledge_job FIELDS status;
  DEFINE INDEX IF NOT EXISTS job_key_unique ON TABLE knowledge_job FIELDS job_key UNIQUE;
  DEFINE INDEX IF NOT EXISTS graph_search_project ON TABLE graph_search_node FIELDS project_id, projection_id;
  DEFINE INDEX IF NOT EXISTS code_symbol_project ON TABLE code_symbol FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS code_symbol_source ON TABLE code_symbol FIELDS project_id, source_entry_id;
  DEFINE TABLE IF NOT EXISTS code_card SCHEMALESS;
  DEFINE INDEX IF NOT EXISTS code_card_snapshot ON TABLE code_card FIELDS project_id, snapshot_id;
  DEFINE INDEX IF NOT EXISTS code_symbol_snapshot ON TABLE code_symbol FIELDS project_id, snapshot_id;
  DEFINE INDEX IF NOT EXISTS code_relation_project ON TABLE code_relation FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS code_relation_snapshot ON TABLE code_relation FIELDS project_id, snapshot_id;
DEFINE INDEX IF NOT EXISTS source_entry_project ON TABLE project_source_entry FIELDS project_id;
DEFINE INDEX IF NOT EXISTS source_entry_snapshot ON TABLE project_source_entry FIELDS snapshot_id;
DEFINE INDEX IF NOT EXISTS source_entry_hash ON TABLE project_source_entry FIELDS content_hash;
  DEFINE INDEX IF NOT EXISTS source_change_snapshot ON TABLE project_source_change FIELDS snapshot_id;
  DEFINE INDEX IF NOT EXISTS retrieval_exact_term ON TABLE retrieval_exact FIELDS project_id, normalized_term;
  DEFINE INDEX IF NOT EXISTS retrieval_exact_item ON TABLE retrieval_exact FIELDS project_id, item_id;
  DEFINE INDEX IF NOT EXISTS retrieval_vector_project ON TABLE retrieval_vector FIELDS project_id, embedding_model;
  DEFINE INDEX IF NOT EXISTS retrieval_item_project ON TABLE retrieval_item FIELDS project_id, source_family;
  DEFINE INDEX IF NOT EXISTS embedding_cache_key ON TABLE embedding_cache FIELDS cache_key UNIQUE;
`;

function utf8Page(text: string, requestedStart: number, requestedBytes: number): {
  body: string;
  span: { start: number; end: number; total_bytes: number };
  next?: number;
} {
  const bytes = Buffer.from(text, 'utf8');
  let start = Math.max(0, Math.min(Math.floor(requestedStart), bytes.length));
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  let end = Math.max(start, Math.min(start + Math.max(0, Math.floor(requestedBytes)), bytes.length));
  while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  return {
    body: bytes.subarray(start, end).toString('utf8'),
    span: { start, end, total_bytes: bytes.length },
    ...(end < bytes.length ? { next: end } : {}),
  };
}
const HNSW_SCHEMA = (): string => `DEFINE INDEX IF NOT EXISTS retrieval_vector_embedding ON TABLE retrieval_vector FIELDS embedding HNSW DIMENSION 384 TYPE ${exp.hnswType()} DIST COSINE;`;
// Only for searches inside the database. Fast search keeps its own indexes in memory and needs neither these nor graph_search_node.
const TEXT_INDEXES = [['chunk_text', 'chunk'], ['source_body_text', 'source_body'], ['graph_search_text', 'graph_search_node']];
const HNSW_SEARCH_EF = 400;
const WIDE_KNN = [400, 1_600];

const VECTOR_SCORE_SCALE = 100_000;

function fuseByRank(lists: LocalSearchHit[][], limit: number): LocalSearchHit[] {
  return lists.flatMap((rows) => rows.map((row, index) => ({ row, score: 1 / (60 + index + 1) })))
    .sort((a, b) => b.score - a.score || a.row.title.localeCompare(b.row.title)).slice(0, limit).map(({ row }) => row);
}

function vectorId(projectId: string, itemId: string): RecordId {
  return new RecordId('retrieval_vector', createHash('sha256').update(`${projectId}\0${itemId}`).digest('hex'));
}

function stableVectorScore(value: number): number {
  return Math.round(value * VECTOR_SCORE_SCALE);
}

export interface GraphSearchSeed {
  projection_id: string;
  project_id: string;
  node_id: string;
  score: number;
}

const GRAPH_SEARCH_KINDS = new Set([
  'plan', 'experiment', 'decision', 'assertion',
  'document', 'task', 'method', 'attempt', 'arm', 'measurement', 'byte_ledger', 'artifact', 'entity',
]);

const CORE_ONTOLOGY: OntologyTermRecord[] = [
  ['entity_type', 'paper', ['publication', 'article', 'preprint']],
  ['entity_type', 'repo', ['repository', 'codebase', 'software']],
  ['entity_type', 'web', ['web result', 'web page', 'website']],
  ['entity_type', 'project', ['research project']],
  ['entity_type', 'document', ['extracted document', 'source document']],
  ['entity_type', 'source_snapshot', ['source revision', 'inventory snapshot']],
  ['entity_type', 'source_file', ['file', 'code file']],
  ['entity_type', 'directory', ['source directory', 'root']],
  ['entity_type', 'code_symbol', ['function', 'class', 'method']],
  ['entity_type', 'code_dependency', ['module', 'library', 'header']],
  ['entity_type', 'session', ['research session']],
  ['entity_type', 'intent', ['session intent']],
  ['entity_type', 'plan', ['research plan', 'plan revision']],
  ['entity_type', 'experiment', ['experiment run', 'evaluation']],
  ['entity_type', 'decision', ['research decision']],
  ['entity_type', 'evidence', ['source evidence']],
  ['entity_type', 'assertion', ['claim', 'fact']],
  ['relation', 'authors', ['authored by']],
  ['relation', 'published_in', ['venue']],
  ['relation', 'publication_year', ['year']],
  ['relation', 'doi', ['digital object identifier']],
  ['relation', 'subject', ['topic']],
  ['relation', 'keywords', ['key terms']],
  ['relation', 'publication_date', ['published at']],
  ['relation', 'page_count', ['pages']],
  ['relation', 'contains', ['contains source']],
  ['relation', 'defines', ['defines symbol']],
  ['relation', 'calls', ['calls symbol']],
  ['relation', 'imports', ['imports dependency']],
  ['relation', 'derived_from', ['derived from source']],
  ['relation', 'supported_by', ['supported by evidence']],
  ['relation', 'supersedes', ['revises', 'replaces']],
  ['relation', 'uses_plan', ['follows plan']],
  ['relation', 'based_on', ['based on experiment']],
  ['relation', 'decides', ['decision about']],
].map(([kind, name, aliases]) => ({
  term_id: createHash('sha256').update(`core\0${kind}\0${name}\0${1}`).digest('hex').slice(0, 24),
  kind: kind as OntologyTermRecord['kind'],
  name: name as string,
  aliases: aliases as string[],
  version: 1,
  status: 'active',
  created_at: '2026-08-26T00:00:00.000Z',
}));

type RecordWithId<T> = T & { id: RecordId };

export interface CodeSourceManifestEntry {
  entry_id: string;
  path: string;
  root: string;
  tracked: boolean;
  size: number;
  content_hash: string;
}

interface RetrievalReference {
  item_id: string;
  project_id: string;
  source_family: 'document' | 'code';
  source_id: string;
  title: string;
  url: string;
  content_hash: string;
  score: number;
  span_start?: number;
  span_end?: number;
  role?: string;
}

export interface RetrievalItemState {
  item_id: string;
  project_id: string;
  source_family: 'document' | 'code';
  source_id: string;
  content_hash: string;
  exact_terms: string[];
  text_hash: string;
  title: string;
  url: string;
  span_start?: number;
  span_end?: number;
  role?: string;
  embedding_model?: string;
  embedding_hash?: string;
}

export interface RetrievalDeltaResult {
  inserted: number;
  updated: number;
  removed: number;
  unchanged: number;
}

export interface RetrievalDeltaPlan extends RetrievalDeltaResult {
  changed_items: RetrievalIndexItem[];
  removed_items: RetrievalItemState[];
  previous_items: RetrievalItemState[];
}

interface UpsertRow { id: RecordId; data: Record<string, unknown> }
const UPSERT_ROWS = 'FOR $row IN $rows { UPSERT $row.id CONTENT $row.data RETURN NONE }';

// Splits rows by count and by a second weight, so one long item cannot make a transaction unbounded.
function* boundedBatches<T>(rows: T[], maxRows: number, weigh: (row: T) => number, maxWeight: number): Generator<T[]> {
  let batch: T[] = [], weight = 0;
  for (const row of rows) {
    const next = weigh(row);
    if (batch.length && (batch.length >= maxRows || weight + next > maxWeight)) { yield batch; batch = []; weight = 0; }
    batch.push(row);
    weight += next;
  }
  if (batch.length) yield batch;
}

export interface RetrievalScope { document_ids: string[]; source_ids: string[]; content_hashes: string[] }

export interface CommitCatalogRevisionInput {
  update_project_profile?: boolean;
  project_id: string;
  asset_id: string;
  kind: CatalogAssetKind;
  operation: CatalogWriteOperation;
  idempotency_key: string;
  request_hash: string;
  expected_revision?: number;
  body?: string;
  body_attachment?: { blob_id: string; byte_length: number };
  fields?: Record<string, unknown>;
  evidence_ids?: string[];
  artifact_references?: ArtifactReference[];
  aliases?: string[];
  protected?: boolean;
  access_tier?: CatalogAccessTier;
  set_current?: boolean;
  missing_fields?: string[];
  effective_at?: string;
  source_sequence?: number;
  source_reference?: string;
  correction_reason?: string;
}

function withoutId<T extends object>(record: RecordWithId<T>): T {
  const { id: _id, ...value } = record;
  return value as T;
}

function catalogRecordId(table: string, value: string): RecordId {
  return new RecordId(table, createHash('sha256').update(value).digest('hex'));
}

export interface KnowledgeWriteKey { key: string; request_hash: string }
type KnowledgeWriteKind = 'assertion' | 'ontology';
interface KnowledgeWriteReceipt {
  project_id: string;
  kind: KnowledgeWriteKind;
  record_id: string;
  request_hash: string;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function uniqueArtifacts(values: ArtifactReference[]): ArtifactReference[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = stableJson(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function rocksDbEndpoint(path: string): string {
  return `rocksdb:${resolve(path).replace(/\\/g, '/')}`;
}

export class ResearchStore {
  private db?: Surreal;
  private opening?: Promise<Surreal>;
  private readonly retrievalReads = new RetrievalReadCache();
  readonly searchIndexes: SearchIndexes;
  documentVectorsOnly = false;
  // Words are searched in memory, so the database holds no text or vector index of its own.
  wordsInMemory = false;
  private jobArchive?: { name: string; sources: Promise<ArchivedJobSources> };
  // True once a compact run has finished on this store; decides the search and row format.
  compacted = false;

  constructor(
    private readonly root: string,
    private readonly endpoint = rocksDbEndpoint(resolve(root, 'surreal', 'rocksdb')),
    private readonly queryTimeoutMs = DEFAULT_RESEARCH_QUERY_TIMEOUT_MS,
    private readonly vectorBackend: 'hnsw' | 'exhaustive' | 'compact' = 'hnsw',
    private readonly databaseNamespace = 'google_surf',
    private readonly databaseName = 'research',
    private readonly openTimeoutMs = 15_000,
  ) {
    // Copies on disk only make sense next to a database on disk.
    this.searchIndexes = new SearchIndexes(async () => await this.open(), endpoint.startsWith('rocksdb:') ? root : undefined);
  }

  // The in-memory indexes follow the writes of this process, so they need a database that nothing else writes.
  get embedded(): boolean { return !/^(?:wss?|https?):\/\//i.test(this.endpoint); }

  isOpen(): boolean {
    return Boolean(this.db || this.opening);
  }

  withRetrievalReadContext<T>(operation: () => Promise<T>): Promise<T> {
    return this.retrievalReads.run(operation);
  }

  private async readSourceBodies(hashes: string[]): Promise<Map<string, { content_hash: string; text: string }>> {
    return await this.retrievalReads.read('source-body', hashes, async missing => {
      const rows = await this.fetchSourceBodies(missing);
      return new Map(rows.map(row => [row.content_hash, row]));
    }, row => retrievalBodyBytes(row.text));
  }

  // By record id and in pages: a list condition on content_hash compares every body with every hash,
  // and one query for a whole project passes the query time limit.
  private async fetchSourceBodies(hashes: string[]): Promise<Array<{ content_hash: string; text: string }>> {
    const db = await this.open();
    const bodies: Array<{ content_hash: string; text: string }> = [];
    for (let index = 0; index < hashes.length; index += 500) {
      const [page] = await db.query<[Array<{ content_hash: string; text: string }>]>(
        'SELECT content_hash, text FROM $body_records WHERE id != NONE',
        { body_records: hashes.slice(index, index + 500).map(hash => new RecordId('source_body', hash)) },
      ).collect();
      for (const row of page) bodies.push(row);
    }
    return bodies;
  }

  async open(): Promise<Surreal> {
    if (this.db) return this.db;
    if (this.opening) return await this.opening;
    this.opening = this.connect();
    try {
      this.db = await this.opening;
      return this.db;
    } finally {
      this.opening = undefined;
    }
  }

  private async connect(): Promise<Surreal> {
    await mkdir(this.root, { recursive: true });
    // The embedded engine otherwise budgets its cache like a dedicated DB server.
    if (this.endpoint.startsWith('rocksdb:')) {
      this.compacted = isCompacted(this.root);
      applyEmbeddedStorageDefaults();
      if (this.compacted) process.env.SURREAL_ROCKSDB_BLOB_COMPRESSION_TYPE ??= 'zstd';
    }
    const [{ Surreal, createRemoteEngines }, { createNodeEngines }] = await Promise.all([
      import('surrealdb'),
      import('@surrealdb/node'),
    ]);
    const db = new Surreal({
      engines: {
        ...createRemoteEngines(),
        // Compact runs without a limit; the engine never finishes opening when the limit is above 255 seconds.
        ...closeAfterRequests(createNodeEngines(this.queryTimeoutMs === Infinity ? {} : {
          query_timeout: Math.max(1, Math.ceil(this.queryTimeoutMs / 1_000)),
          transaction_timeout: Math.max(60, Math.ceil(this.queryTimeoutMs / 1_000)),
        })),
      },
    });
    const remote = /^(?:wss?|https?):\/\//i.test(this.endpoint);
    const token = process.env.SURF_RESEARCH_DB_TOKEN?.trim();
    const username = process.env.SURF_RESEARCH_DB_USERNAME?.trim();
    const password = process.env.SURF_RESEARCH_DB_PASSWORD;
    if (remote && !token && !(username && password)) {
      throw new Error('remote research database requires SURF_RESEARCH_DB_TOKEN or SURF_RESEARCH_DB_USERNAME and SURF_RESEARCH_DB_PASSWORD');
    }
    const authentication = token || (username && password ? { username, password } : undefined);
    const connect = db.connect(this.endpoint, {
      namespace: this.databaseNamespace,
      database: this.databaseName,
      ...(authentication ? { authentication } : {}),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        connect,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`research database open timed out after ${this.openTimeoutMs / 1_000} seconds`)), this.openTimeoutMs);
        }),
      ]);
    } catch (error) {
      void db.close().catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
    }
    await db.query(SCHEMA).collect();
    // A compacted store may have no such index yet; it is then built in the background, because it takes minutes.
    const build = this.compacted ? ' CONCURRENTLY' : '';
    if (!this.wordsInMemory) await db.query(TEXT_INDEXES.map(([name, table]) => (
      `DEFINE INDEX IF NOT EXISTS ${name} ON TABLE ${table} FIELDS text FULLTEXT ANALYZER research_text BM25${build}`)).join(';')).collect();
    if (this.wordsInMemory) {
      // Indexes of an older store stay until it is compacted.
    } else if (this.vectorBackend === 'hnsw' || this.vectorBackend === 'compact') {
      await db.query(HNSW_SCHEMA().replace(/;$/, build)).collect();
    } else {
      await db.query('REMOVE INDEX IF EXISTS retrieval_vector_embedding ON TABLE retrieval_vector;').collect();
    }
    for (const term of CORE_ONTOLOGY) {
      const id = new RecordId('ontology_term', term.term_id);
      if (!await db.select(id)) {
        await db.create<OntologyTermRecord>(id).content(term as unknown as Record<string, unknown>);
      }
    }
    return db;
  }

  async close(): Promise<void> {
    const db = this.db;
    this.db = undefined;
    if (db) await db.close();
  }

  private async transaction<T>(
    db: Surreal,
    operation: (tx: SurrealTransaction) => Promise<T>,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      const tx = await db.beginTransaction();
      try {
        const result = await operation(tx);
        await tx.commit();
        return result;
      } catch (error) {
        lastError = error;
        await tx.cancel().catch(() => {});
        if (!isRetryableTransactionError(error) || attempt === 4) throw error;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  async getProject(projectId: string): Promise<ProjectRecord | undefined> {
    const db = await this.open();
    const value = await db.select<ProjectRecord>(new RecordId('project', projectId));
    return value ? withoutId(value as RecordWithId<ProjectRecord>) : undefined;
  }

  async putProject(project: ProjectRecord): Promise<ProjectRecord> {
    const db = await this.open();
    const value = await db.upsert<ProjectRecord>(new RecordId('project', project.project_id))
      .content(project as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<ProjectRecord>);
  }

  async forgetProject(projectId: string, now: string): Promise<ProjectRecord> {
    const db = await this.open();
    const value = await db.update<ProjectRecord>(new RecordId('project', projectId)).merge({
      status: 'forgotten',
      forgot_at: now,
      updated_at: now,
    }).retry({ attempts: 5, retryable: isTransactionConflict });
    await this.searchIndexes.forget(projectId);
    return withoutId(value as RecordWithId<ProjectRecord>);
  }

  async restoreProject(projectId: string, now: string): Promise<ProjectRecord> {
    const db = await this.open();
    const value = await db.update<ProjectRecord>(new RecordId('project', projectId)).patch([
      { op: 'remove', path: '/forgot_at' },
      { op: 'replace', path: '/status', value: 'active' },
      { op: 'replace', path: '/updated_at', value: now },
    ]).retry({ attempts: 5, retryable: isTransactionConflict });
    return withoutId(value as RecordWithId<ProjectRecord>);
  }

  async listProjects(): Promise<ProjectRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[ProjectRecord[]]>(
      `SELECT project_id, name, status, created_at, updated_at,
        active_plan_revision_id, current_plan_asset_id, current_plan_revision_id,
        active_source_snapshot_id, active_code_snapshot_id, code_prune_pending, function_cards_snapshot_id,
        active_graph_projection_id,
        graph_dirty_at, active_graph_dirty_at, catalog_generation, purpose,
        user_constraints, protected_parent_ids
       FROM project WHERE status = NONE OR status = 'active' ORDER BY updated_at DESC`,
    ).collect();
    return rows;
  }

  async updateProjectContext(
    projectId: string,
    patch: Partial<Pick<ProjectRecord, 'purpose' | 'user_constraints' | 'protected_parent_ids'>>,
  ): Promise<ProjectRecord> {
    const db = await this.open();
    const id = new RecordId('project', projectId);
    const current = await db.select<ProjectRecord>(id);
    if (!current) throw new Error(`project not found: ${projectId}`);
    const value = await db.update<ProjectRecord>(id).merge({
      ...patch,
      catalog_generation: Number(current.catalog_generation ?? 0) + 1,
      updated_at: new Date().toISOString(),
    });
    return withoutId(value as RecordWithId<ProjectRecord>);
  }

  async getOperationReceipt(
    projectId: string,
    idempotencyKey: string,
  ): Promise<DurableWriteReceipt | undefined> {
    const db = await this.open();
    const value = await db.select<DurableWriteReceipt>(
      catalogRecordId('operation_receipt', `${projectId}\0${idempotencyKey}`),
    );
    return value ? withoutId(value as RecordWithId<DurableWriteReceipt>) : undefined;
  }

  async updateOperationReceipt(receipt: DurableWriteReceipt): Promise<DurableWriteReceipt> {
    const db = await this.open();
    const value = await db.upsert<DurableWriteReceipt>(
      catalogRecordId('operation_receipt', `${receipt.project_id}\0${receipt.idempotency_key}`),
    ).content(receipt as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<DurableWriteReceipt>);
  }

  async putContentBlobChunks(
    blobId: string,
    byteLength: number,
    chunks: AsyncIterable<Buffer>,
  ): Promise<void> {
    const db = await this.open();
    const blobRecordId = catalogRecordId('content_blob', blobId);
    const existing = await db.select<{ complete?: boolean; byte_length?: number }>(blobRecordId);
    if (existing?.complete && existing.byte_length === byteLength) return;
    let chunkIndex = 0;
    for await (const chunk of chunks) {
      await db.upsert(catalogRecordId('content_blob_chunk', `${blobId}\0${chunkIndex}`)).content({
        blob_id: blobId,
        chunk_index: chunkIndex,
        byte_length: chunk.length,
        data_base64: chunk.toString('base64'),
      });
      chunkIndex++;
    }
    await db.upsert(blobRecordId).content({
      blob_id: blobId,
      encoding: 'utf-8',
      storage: 'chunks',
      byte_length: byteLength,
      chunk_bytes: 256 * 1024,
      chunk_count: chunkIndex,
      complete: true,
      created_at: new Date().toISOString(),
    });
  }

  async getOperationReceiptByJobId(jobId: string): Promise<DurableWriteReceipt | undefined> {
    const db = await this.open();
    const [rows] = await db.query<[DurableWriteReceipt[]]>(
      'SELECT * OMIT id FROM operation_receipt WHERE index_job_id = $job_id LIMIT 1',
      { job_id: jobId },
    ).collect();
    return rows[0];
  }

  async getCatalogAsset(projectId: string, assetOrAliasId: string): Promise<CatalogAssetRecord | undefined> {
    const db = await this.open();
    const direct = await db.select<CatalogAssetRecord>(catalogRecordId('catalog_asset', assetOrAliasId));
    if (direct && direct.project_id === projectId) {
      return withoutId(direct as RecordWithId<CatalogAssetRecord>);
    }
    const alias = await db.select<{ project_id: string; asset_id: string }>(
      catalogRecordId('catalog_alias', `${projectId}\0${assetOrAliasId}`),
    );
    if (!alias || alias.project_id !== projectId) return undefined;
    const resolved = await db.select<CatalogAssetRecord>(catalogRecordId('catalog_asset', alias.asset_id));
    return resolved ? withoutId(resolved as RecordWithId<CatalogAssetRecord>) : undefined;
  }

  async getCatalogRevision(
    revisionId: string,
  ): Promise<CatalogRevisionRecord | undefined> {
    const db = await this.open();
    const value = await db.select<CatalogRevisionRecord>(
      catalogRecordId('catalog_revision', revisionId),
    );
    return value
      ? await this.hydrateArtifactManifest(
        db,
        withoutId(value as RecordWithId<CatalogRevisionRecord>),
      )
      : undefined;
  }

  private async hydrateArtifactManifest(
    db: Surreal,
    revision: CatalogRevisionRecord,
  ): Promise<CatalogRevisionRecord> {
    if (!revision.artifact_manifest_id || revision.artifact_references?.length) return revision;
    const manifest = await db.select<{ references?: ArtifactReference[] }>(
      catalogRecordId('artifact_manifest', revision.artifact_manifest_id),
    );
    return {
      ...revision,
      artifact_references: manifest?.references ?? [],
    };
  }

  async commitCatalogRevision(input: CommitCatalogRevisionInput): Promise<DurableWriteReceipt> {
    const db = await this.open();
    const receiptId = catalogRecordId(
      'operation_receipt',
      `${input.project_id}\0${input.idempotency_key}`,
    );
    const previousReceipt = await db.select<DurableWriteReceipt>(receiptId);
    if (previousReceipt) {
      const receipt = withoutId(previousReceipt as RecordWithId<DurableWriteReceipt>);
      if (receipt.request_hash !== input.request_hash) {
        throw new Error('idempotency key conflict: the key was already committed with different content');
      }
      return { ...receipt, applied_this_request: false, idempotent_replay: true };
    }
    return await this.transaction(db, async (tx) => {
      const concurrentReceipt = await tx.select<DurableWriteReceipt>(receiptId);
      if (concurrentReceipt) {
        const receipt = withoutId(concurrentReceipt as RecordWithId<DurableWriteReceipt>);
        if (receipt.request_hash !== input.request_hash) {
          throw new Error('idempotency key conflict: the key was already committed with different content');
        }
        return { ...receipt, applied_this_request: false, idempotent_replay: true };
      }
      const assetId = catalogRecordId('catalog_asset', input.asset_id);
      const storedAsset = await tx.select<CatalogAssetRecord>(assetId);
      const currentAsset = storedAsset
        ? withoutId(storedAsset as RecordWithId<CatalogAssetRecord>)
        : undefined;
      if (input.operation !== 'create' && !currentAsset) {
        throw new Error(`asset not found: ${input.asset_id}`);
      }
      if (input.expected_revision !== undefined
        && input.expected_revision !== (currentAsset?.current_revision ?? 0)) {
        throw new Error(
          `revision conflict: expected ${input.expected_revision}, current ${currentAsset?.current_revision ?? 0}`,
        );
      }
      const prior = currentAsset
        ? await tx.select<CatalogRevisionRecord>(
          catalogRecordId('catalog_revision', currentAsset.current_revision_id),
        )
        : undefined;
      const previous = prior
        ? withoutId(prior as RecordWithId<CatalogRevisionRecord>)
        : undefined;
      if (input.operation === 'relocate') {
        const locationFields = new Set(['source_locator', 'path', 'location', 'current_location',
          'historical_locations', 'available', 'verification']);
        const changedConditions = Object.keys(input.fields ?? {}).filter(key => !locationFields.has(key)
          && stableJson(input.fields![key]) !== stableJson(previous?.fields[key]));
        if (changedConditions.length) throw new Error(`relocate only changes locations, not evaluation conditions: ${changedConditions.join(', ')}; use patch or correct`);
        if (input.body !== undefined || input.body_attachment) throw new Error('relocate cannot replace record content; use patch or correct');
      }
      let previousArtifactReferences = previous?.artifact_references ?? [];
      if (previous?.artifact_manifest_id && !previousArtifactReferences.length) {
        const manifest = await tx.select<{ references?: ArtifactReference[] }>(
          catalogRecordId('artifact_manifest', previous.artifact_manifest_id),
        );
        previousArtifactReferences = manifest?.references ?? [];
      }
      if (input.body !== undefined && input.body_attachment) {
        throw new Error('body and body_attachment cannot be combined');
      }
      const bodyBytes = input.body === undefined ? undefined : Buffer.from(input.body, 'utf8');
      const bodyBlobId = input.body_attachment?.blob_id ?? (bodyBytes
        ? createHash('sha256').update(bodyBytes).digest('hex')
        : previous?.body_blob_id);
      const submittedBodyBytes = input.body_attachment?.byte_length ?? bodyBytes?.length;
      const fields = input.operation === 'create' && !currentAsset
        ? { ...(input.fields ?? {}) }
        : { ...(previous?.fields ?? {}), ...(input.fields ?? {}) };
      validateCatalogFields(input.kind, fields, input.missing_fields ?? previous?.missing_fields ?? [],
        previous?.fields, input.operation === 'relocate');
      const evidenceIds = [...new Set([
        ...(previous?.evidence_ids ?? []),
        ...(input.evidence_ids ?? []),
      ])];
      const relocatingIds = new Set(input.operation === 'relocate'
        ? (input.artifact_references ?? []).map(reference => reference.artifact_id) : []);
      if (input.operation === 'relocate') {
        for (const reference of input.artifact_references ?? []) {
          const prior = previousArtifactReferences.find(row => row.artifact_id === reference.artifact_id);
          if (prior?.content_hash && reference.content_hash && prior.content_hash !== reference.content_hash) {
            throw new Error('relocate cannot change artifact content_hash; use a new artifact ID or a correction');
          }
        }
      }
      const artifactReferences = uniqueArtifacts([
        ...previousArtifactReferences.filter(reference => !relocatingIds.has(reference.artifact_id)),
        ...(input.artifact_references ?? []),
      ]);
      const artifactManifestId = artifactReferences.length
        ? createHash('sha256').update(stableJson(artifactReferences)).digest('hex')
        : undefined;
      const aliases = [...new Set([...(currentAsset?.aliases ?? []), ...(input.aliases ?? [])])];
      const missingFields = input.missing_fields ?? previous?.missing_fields ?? [];
      const protectedValue = input.protected ?? currentAsset?.protected ?? false;
      const accessTier: CatalogAccessTier = input.access_tier ?? currentAsset?.access_tier
        ?? (protectedValue || ['project', 'plan', 'task'].includes(input.kind) ? 'hot'
          : ['artifact', 'document'].includes(input.kind) ? 'cold' : 'warm');
      const changedFields = [
        ...(bodyBlobId !== previous?.body_blob_id ? ['body'] : []),
        ...(stableJson(fields) !== stableJson(previous?.fields ?? {}) ? Object.keys(input.fields ?? {}) : []),
        ...(stableJson(evidenceIds) !== stableJson(previous?.evidence_ids ?? []) ? ['evidence_ids'] : []),
        ...(stableJson(artifactReferences) !== stableJson(previousArtifactReferences)
          ? ['artifact_references'] : []),
        ...(stableJson(aliases) !== stableJson(currentAsset?.aliases ?? []) ? ['aliases'] : []),
        ...(protectedValue !== (currentAsset?.protected ?? false) ? ['protected'] : []),
        ...(accessTier !== currentAsset?.access_tier ? ['access_tier'] : []),
        ...(stableJson(missingFields) !== stableJson(previous?.missing_fields ?? []) ? ['missing_fields'] : []),
      ].filter((value, index, values) => values.indexOf(value) === index);
      const changed = !currentAsset || changedFields.length > 0
        || input.operation === 'correct'
        || input.effective_at !== previous?.effective_at
        || input.source_reference !== previous?.source_reference;
      if (input.operation === 'create' && currentAsset && changed) {
        throw new Error(`asset already exists with different content: ${input.asset_id}; use patch`);
      }
      const committedAt = new Date().toISOString();
      const operationId = randomUUID();
      const revisionNumber = changed ? (currentAsset?.current_revision ?? 0) + 1 : currentAsset!.current_revision;
      const revisionId = changed ? `${input.asset_id}:v${revisionNumber}` : currentAsset!.current_revision_id;
      const indexJobId = changed
        ? createHash('sha256').update(`catalog-index\0${input.project_id}\0${revisionId}`).digest('hex')
        : undefined;
      if (changed) {
        if (bodyBytes && bodyBlobId) {
          await tx.upsert(catalogRecordId('content_blob', bodyBlobId)).content({
            blob_id: bodyBlobId,
            encoding: 'utf-8',
            byte_length: bodyBytes.length,
            text: input.body,
            created_at: committedAt,
          });
        }
        if (artifactManifestId) {
          await tx.upsert(catalogRecordId('artifact_manifest', artifactManifestId)).content({
            manifest_id: artifactManifestId,
            reference_count: artifactReferences.length,
            references: artifactReferences,
            created_at: committedAt,
          });
          for (let index = 0; index < artifactReferences.length; index += 500) {
            const batch = artifactReferences.slice(index, index + 500);
            await tx.insert(new Table('artifact_record'), batch.map((reference) => ({
              id: catalogRecordId(
                'artifact_record',
                createHash('sha256').update(`${input.project_id}\0${reference.artifact_id}`).digest('hex'),
              ),
              project_id: input.project_id,
              artifact_id: reference.artifact_id,
              first_record_id: input.asset_id,
              first_seen_at: committedAt,
            }))).ignore();
            await tx.insert(new Table('artifact_location_observation'), batch.map((reference) => {
              const location = reference.location ?? reference.path;
              const observationKey = stableJson({
                project_id: input.project_id,
                artifact_id: reference.artifact_id,
                location,
                member: reference.member,
                content_hash: reference.content_hash,
                available: reference.available,
                verification: reference.verification,
              });
              return {
                id: catalogRecordId(
                  'artifact_location_observation',
                  createHash('sha256').update(observationKey).digest('hex'),
                ),
                project_id: input.project_id,
                artifact_id: reference.artifact_id,
                record_id: input.asset_id,
                revision_id: revisionId,
                ...(location ? { location } : {}),
                ...(reference.member ? { member: reference.member } : {}),
                ...(reference.size !== undefined ? { size: reference.size } : {}),
                ...(reference.media_type ? { media_type: reference.media_type } : {}),
                ...(reference.content_hash ? { content_hash: reference.content_hash } : {}),
                ...(reference.role ? { role: reference.role } : {}),
                ...(reference.available !== undefined ? { available: reference.available } : {}),
                verification: reference.verification ?? 'declared',
                observed_at: reference.observed_at ?? committedAt,
              };
            })).ignore();
          }
        }
        const revision: CatalogRevisionRecord = {
          revision_id: revisionId,
          asset_id: input.asset_id,
          project_id: input.project_id,
          kind: input.kind,
          revision: revisionNumber,
          operation: input.operation,
          ...(currentAsset ? { parent_revision_id: currentAsset.current_revision_id } : {}),
          ...(bodyBlobId ? { body_blob_id: bodyBlobId } : {}),
          body_bytes: submittedBodyBytes ?? previous?.body_bytes ?? 0,
          fields,
          evidence_ids: evidenceIds,
          artifact_references: [],
          ...(artifactManifestId ? {
            artifact_manifest_id: artifactManifestId,
            artifact_reference_count: artifactReferences.length,
          } : {}),
          changed_fields: changedFields,
          missing_fields: missingFields,
          ...(input.effective_at ? { effective_at: input.effective_at } : previous?.effective_at
            ? { effective_at: previous.effective_at } : {}),
          recorded_at: committedAt,
          ...(input.source_sequence !== undefined ? { source_sequence: input.source_sequence } : {}),
          ...(input.source_reference ? { source_reference: input.source_reference } : {}),
          ...(input.correction_reason ? { correction_reason: input.correction_reason } : {}),
        };
        const asset: CatalogAssetRecord = {
          asset_id: input.asset_id,
          project_id: input.project_id,
          kind: input.kind,
          status: currentAsset?.status ?? 'active',
          current_revision: revisionNumber,
          current_revision_id: revisionId,
          aliases,
          protected: protectedValue,
          access_tier: accessTier,
          created_at: currentAsset?.created_at ?? committedAt,
          updated_at: committedAt,
        };
        await tx.upsert(catalogRecordId('catalog_revision', revisionId))
          .content(revision as unknown as Record<string, unknown>);
        await tx.upsert(assetId).content(asset as unknown as Record<string, unknown>);
        const event: CatalogTimelineEvent = {
          event_id: operationId,
          project_id: input.project_id,
          asset_id: input.asset_id,
          revision_id: revisionId,
          revision: revisionNumber,
          kind: input.kind,
          operation: input.operation,
          ...(revision.effective_at ? { effective_at: revision.effective_at } : {}),
          recorded_at: committedAt,
          ...(revision.source_sequence !== undefined ? { source_sequence: revision.source_sequence } : {}),
          changed_fields: changedFields,
          ...(input.correction_reason ? { reason: input.correction_reason } : {}),
        };
        await tx.upsert(catalogRecordId('catalog_event', operationId))
          .content(event as unknown as Record<string, unknown>);
        for (const alias of aliases) {
          await tx.upsert(catalogRecordId('catalog_alias', `${input.project_id}\0${alias}`)).content({
            project_id: input.project_id,
            alias,
            asset_id: input.asset_id,
            updated_at: committedAt,
          });
        }
        const projectId = new RecordId('project', input.project_id);
        const project = await tx.select<ProjectRecord>(projectId);
        if (project) {
          await tx.update(projectId).merge({
            catalog_generation: Number(project.catalog_generation ?? 0) + 1,
            graph_dirty_at: committedAt,
            ...(input.kind === 'project' && input.update_project_profile && input.asset_id === input.project_id ? {
              project_profile_asset_id: input.asset_id,
              project_profile_revision_id: revisionId,
              ...(typeof fields.name === 'string' ? { name: fields.name } : {}),
              ...(typeof fields.purpose === 'string' ? { purpose: fields.purpose } : {}),
              ...(Array.isArray(fields.user_constraints)
                ? { user_constraints: fields.user_constraints } : {}),
              ...(Array.isArray(fields.protected_parent_ids)
                ? { protected_parent_ids: fields.protected_parent_ids } : {}),
            } : {}),
            ...(input.kind === 'plan' && input.set_current !== false ? {
              current_plan_asset_id: input.asset_id,
              current_plan_revision_id: revisionId,
            } : {}),
            updated_at: committedAt,
          });
        }
        const job: KnowledgeJobRecord = {
          job_id: indexJobId!,
          job_key: `retrieval_index\0${input.project_id}\0${revisionId}`,
          project_id: input.project_id,
          kind: 'retrieval_index',
          status: 'queued',
          source_hash: revisionId,
          schema_version: 'catalog-record-v1',
          algorithm_version: 'retrieval-v3-item-delta',
          affected_source_ids: [input.asset_id],
          attempts: 0,
          revision: 0,
          created_at: committedAt,
          updated_at: committedAt,
        };
        await tx.upsert(new RecordId('knowledge_job', indexJobId!))
          .content(job as unknown as Record<string, unknown>);
      }
      if (!changed && input.kind === 'plan' && input.set_current !== false) {
        const projectId = new RecordId('project', input.project_id);
        const project = await tx.select<ProjectRecord>(projectId);
        if (project && (project.current_plan_asset_id !== input.asset_id
          || project.current_plan_revision_id !== revisionId)) {
          await tx.update(projectId).merge({
            current_plan_asset_id: input.asset_id,
            current_plan_revision_id: revisionId,
            catalog_generation: Number(project.catalog_generation ?? 0) + 1,
            updated_at: committedAt,
          });
        }
      }
      const receipt: DurableWriteReceipt = {
        project_id: input.project_id,
        record_id: input.asset_id,
        revision: revisionNumber,
        revision_id: revisionId,
        operation_id: operationId,
        idempotency_key: input.idempotency_key,
        durability: 'committed',
        changed,
        applied_this_request: true,
        idempotent_replay: false,
        changed_fields: changedFields,
        ...(currentAsset ? { previous_revision: currentAsset.current_revision } : {}),
        ...(currentAsset ? { previous_revision_id: currentAsset.current_revision_id } : {}),
        stored_fields: [
          ...Object.keys(fields),
          ...(bodyBlobId ? ['body'] : []),
          ...(evidenceIds.length ? ['evidence_ids'] : []),
          ...(artifactReferences.length ? ['artifact_references'] : []),
        ],
        body_bytes_received: submittedBodyBytes ?? 0,
        body_bytes_stored: submittedBodyBytes ?? previous?.body_bytes ?? 0,
        artifact_references_received: input.artifact_references?.length ?? 0,
        artifact_references_stored: artifactReferences.length,
        omitted_fields: [],
        truncated: false,
        index_state: changed ? 'queued' : 'current',
        ...(indexJobId ? { index_job_id: indexJobId } : {}),
        readback: { action: 'get', record_id: input.asset_id },
        request_hash: input.request_hash,
        committed_at: committedAt,
      };
      await tx.upsert(receiptId).content(receipt as unknown as Record<string, unknown>);
      return receipt;
    });
  }

  async getCatalogRecord(
    projectId: string,
    assetOrAliasId: string,
    revisionNumber?: number,
    bodyStart = 0,
    bodyBytes = 64 * 1024,
    artifactStart = 0,
    artifactLimit = 200,
  ): Promise<CatalogRecordReadback | undefined> {
    const db = await this.open();
    const asset = await this.getCatalogAsset(projectId, assetOrAliasId);
    if (!asset) return undefined;
    let revision: CatalogRevisionRecord | undefined;
    if (revisionNumber === undefined) revision = await this.getCatalogRevision(asset.current_revision_id);
    else {
      const [rows] = await db.query<[CatalogRevisionRecord[]]>(
        `SELECT * OMIT id FROM catalog_revision
         WHERE asset_id = $asset_id AND revision = $revision LIMIT 1`,
        { asset_id: asset.asset_id, revision: revisionNumber },
      ).collect();
      revision = rows[0];
    }
    if (!revision) return undefined;
    revision = await this.hydrateArtifactManifest(db, revision);
    const artifactTotal = revision.artifact_references.length;
    const artifactOffset = Math.max(0, Math.min(artifactStart, artifactTotal));
    const artifactEnd = Math.min(artifactTotal, artifactOffset + Math.max(1, artifactLimit));
    revision = {
      ...revision,
      artifact_reference_count: revision.artifact_reference_count ?? artifactTotal,
      artifact_references: revision.artifact_references.slice(artifactOffset, artifactEnd),
    };
    let body: string | undefined;
    let bodySpan: CatalogRecordReadback['body_span'];
    let nextBodyOffset: number | undefined;
    const omittedFields: string[] = [];
    if (revision.body_blob_id) {
      if (bodyBytes === 0) {
        bodySpan = {
          start: Math.max(0, Math.min(bodyStart, revision.body_bytes)),
          end: Math.max(0, Math.min(bodyStart, revision.body_bytes)),
          total_bytes: revision.body_bytes,
        };
        omittedFields.push('body');
      }
    }
    if (revision.body_blob_id && bodyBytes > 0) {
      const blob = await db.select<{
        text?: string;
        storage?: 'chunks';
        byte_length: number;
        chunk_bytes?: number;
      }>(
        catalogRecordId('content_blob', revision.body_blob_id),
      );
      if (blob) {
        const totalBytes = blob.byte_length;
        let start = Math.max(0, Math.min(bodyStart, totalBytes));
        let bytes: Buffer;
        let localStart = start;
        if (blob.storage === 'chunks') {
          const chunkBytes = blob.chunk_bytes ?? 256 * 1024;
          const firstChunk = Math.floor(start / chunkBytes);
          const requestedEnd = Math.max(start, Math.min(start + bodyBytes, totalBytes));
          const lastChunk = Math.floor(Math.max(start, requestedEnd - 1) / chunkBytes);
          const [rows] = await db.query<[Array<{ chunk_index: number; data_base64: string }>]>(
            `SELECT chunk_index, data_base64 FROM content_blob_chunk
             WHERE blob_id = $blob_id AND chunk_index >= $first AND chunk_index <= $last
             ORDER BY chunk_index ASC`,
            { blob_id: revision.body_blob_id, first: firstChunk, last: lastChunk },
          ).collect();
          bytes = Buffer.concat(rows.map((row) => Buffer.from(row.data_base64, 'base64')));
          localStart = start - firstChunk * chunkBytes;
        } else {
          bytes = Buffer.from(blob.text ?? '', 'utf8');
        }
        while (start < totalBytes && (bytes[localStart] & 0xc0) === 0x80) {
          start++;
          localStart++;
        }
        let localEnd = Math.max(localStart, Math.min(localStart + bodyBytes, bytes.length));
        while (localEnd > localStart && start + localEnd - localStart < totalBytes
          && (bytes[localEnd] & 0xc0) === 0x80) localEnd--;
        const end = start + localEnd - localStart;
        body = bytes.subarray(localStart, localEnd).toString('utf8');
        bodySpan = { start, end, total_bytes: totalBytes };
        if (end < totalBytes) nextBodyOffset = end;
      }
    }
    return {
      asset,
      revision,
      ...(body !== undefined ? { body } : {}),
      ...(bodySpan ? { body_span: bodySpan } : {}),
      ...(nextBodyOffset !== undefined ? { next_body_offset: nextBodyOffset } : {}),
      artifact_span: { start: artifactOffset, end: artifactEnd, total: artifactTotal },
      ...(artifactEnd < artifactTotal ? { next_artifact_offset: artifactEnd } : {}),
      ...(omittedFields.length ? { omitted_fields: omittedFields } : {}),
    };
  }

  async listCurrentCatalogRevisions(
    projectId: string,
    kind: CatalogAssetKind,
    limit = 200,
  ): Promise<CatalogRevisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[CatalogRevisionRecord[]]>(
      `SELECT * OMIT id FROM catalog_revision
       WHERE project_id = $project_id AND kind = $kind
         AND revision_id IN (
           SELECT VALUE current_revision_id FROM catalog_asset
           WHERE project_id = $project_id AND kind = $kind AND status = 'active'
         )
       ORDER BY recorded_at ASC LIMIT $limit`,
      { project_id: projectId, kind, limit: Math.min(500, Math.max(1, limit)) },
    ).collect();
    return rows;
  }

  async listCatalogAssets(
    projectId: string,
    options: { kind?: CatalogAssetKind; after?: string; limit?: number } = {},
  ): Promise<CatalogAssetRecord[]> {
    const db = await this.open();
    const limit = Math.min(100, Math.max(1, options.limit ?? 20));
    const [rows] = await db.query<[CatalogAssetRecord[]]>(
      `SELECT * OMIT id FROM catalog_asset
       WHERE project_id = $project_id
         AND ($kind = NONE OR kind = $kind)
         AND ($after = NONE OR asset_id > $after)
       ORDER BY asset_id ASC LIMIT $limit`,
      { project_id: projectId, kind: options.kind, after: options.after, limit },
    ).collect();
    return rows;
  }

  async listCatalogRevisions(projectId: string, assetId: string): Promise<CatalogRevisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[CatalogRevisionRecord[]]>(
      `SELECT * OMIT id FROM catalog_revision
       WHERE project_id = $project_id AND asset_id = $asset_id
       ORDER BY revision ASC`,
      { project_id: projectId, asset_id: assetId },
    ).collect();
    return await Promise.all(rows.map(async (revision) => await this.hydrateArtifactManifest(db, revision)));
  }

  async catalogRevisionFields(revisionIds: string[]): Promise<Array<{ revision_id: string; fields?: Record<string, unknown> }>> {
    const db = await this.open();
    const [rows] = await db.query<[Array<{ revision_id: string; fields?: Record<string, unknown> }>]>(
      'SELECT revision_id, fields FROM $ids WHERE id != NONE', { ids: revisionIds.map((id) => catalogRecordId('catalog_revision', id)) },
    ).collect();
    return rows;
  }

  // The start of each body, read by record id; bodies kept in chunks give their first chunk.
  async blobTexts(blobIds: string[], chars = 2_000): Promise<Array<{ blob_id: string; text: string }>> {
    const db = await this.open();
    const [blobs] = await db.query<[Array<{ blob_id: string; storage?: string; text: string }>]>(
      "SELECT blob_id, storage, string::slice(text ?? '', 0, $chars) AS text FROM $ids WHERE id != NONE",
      { ids: blobIds.map((id) => catalogRecordId('content_blob', id)), chars },
    ).collect();
    const chunked = blobs.filter((blob) => blob.storage === 'chunks');
    if (!chunked.length) return blobs;
    const [chunks] = await db.query<[Array<{ blob_id: string; data_base64: string }>]>(
      'SELECT blob_id, data_base64 FROM $ids WHERE id != NONE',
      { ids: chunked.map((blob) => catalogRecordId('content_blob_chunk', `${blob.blob_id}\u00000`)) },
    ).collect();
    const first = new Map(chunks.map((chunk) => [chunk.blob_id, Buffer.from(chunk.data_base64, 'base64').toString('utf8').slice(0, chars)]));
    return blobs.map((blob) => ({ blob_id: blob.blob_id, text: first.get(blob.blob_id) ?? blob.text }));
  }

  // Revisions carry only the fields the graph reads; they are fetched in pages so the rest is released at once.
  async listCatalogGraphRecords(projectId: string): Promise<{
    assets: CatalogAssetRecord[];
    revisions: CatalogRevisionRecord[];
  }> {
    const db = await this.open();
    const [assets] = await db.query<[CatalogAssetRecord[]]>(
      `SELECT * OMIT id FROM catalog_asset
       WHERE project_id = $project_id ORDER BY asset_id ASC`,
      { project_id: projectId },
    ).collect();
    const [ids] = await db.query<[Array<{ id: RecordId }>]>(
      `SELECT id, asset_id, revision FROM catalog_revision
       WHERE project_id = $project_id ORDER BY asset_id ASC, revision ASC`,
      { project_id: projectId },
    ).collect();
    const revisions: CatalogRevisionRecord[] = [];
    for (let index = 0; index < ids.length; index += 200) {
      const page = ids.slice(index, index + 200).map((row) => row.id);
      const [rows] = await db.query<[Array<CatalogRevisionRecord & { id: RecordId }>]>('SELECT * FROM $ids WHERE id != NONE', { ids: page }).collect();
      const byId = new Map(rows.map((row) => [String(row.id.id), row]));
      for (const id of page) {
        const row = byId.get(String(id.id));
        if (!row) continue;
        const { id: _id, ...revision } = row;
        revisions.push({ ...revision, fields: graphRevisionFields(revision.fields ?? {}) });
      }
    }
    return { assets, revisions };
  }

  async putCatalogMigrationJournal(record: Record<string, unknown> & { journal_id: string }): Promise<void> {
    const db = await this.open();
    await db.upsert(catalogRecordId('catalog_migration_journal', record.journal_id)).content(record);
  }

  async listCatalogTimeline(
    projectId: string,
    options: { after?: string; before?: string; limit?: number } = {},
  ): Promise<CatalogTimelineEvent[]> {
    const db = await this.open();
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));
    const [rows] = await db.query<[CatalogTimelineEvent[]]>(
      `SELECT * OMIT id FROM catalog_event
       WHERE project_id = $project_id
         AND ($after = NONE OR recorded_at > $after)
         AND ($before = NONE OR recorded_at <= $before)
       ORDER BY recorded_at ASC, source_sequence ASC, event_id ASC LIMIT $limit`,
      { project_id: projectId, after: options.after, before: options.before, limit },
    ).collect();
    return rows;
  }

  async findCatalogPlanAt(
    projectId: string,
    asOf: string,
  ): Promise<CatalogRecordReadback | undefined> {
    const db = await this.open();
    const [rows] = await db.query<[CatalogRevisionRecord[]]>(
      `SELECT * OMIT id FROM catalog_revision
       WHERE project_id = $project_id AND kind = 'plan'
         AND ((effective_at != NONE AND effective_at <= $as_of)
           OR (effective_at = NONE AND recorded_at <= $as_of))
       LIMIT 10000`,
      { project_id: projectId, as_of: asOf },
    ).collect();
    rows.sort((left, right) => {
      const leftTime = left.effective_at ?? left.recorded_at;
      const rightTime = right.effective_at ?? right.recorded_at;
      return rightTime.localeCompare(leftTime)
        || (right.source_sequence ?? -1) - (left.source_sequence ?? -1)
        || right.recorded_at.localeCompare(left.recorded_at)
        || right.revision_id.localeCompare(left.revision_id);
    });
    const selected = rows[0];
    return selected
      ? await this.getCatalogRecord(projectId, selected.asset_id, selected.revision, 0, 256 * 1024)
      : undefined;
  }

  async listDirtyProjects(): Promise<ProjectRecord[]> {
    return (await this.listProjects()).filter((project) => (
      !!project.graph_dirty_at && project.graph_dirty_at !== project.active_graph_dirty_at
    ));
  }

  async getMemorySession(memoryHandle: string): Promise<MemorySessionRecord | undefined> {
    const db = await this.open();
    const value = await db.select<MemorySessionRecord>(new RecordId('memory_session', memoryHandle));
    return value ? withoutId(value as RecordWithId<MemorySessionRecord>) : undefined;
  }

  async putMemorySession(session: MemorySessionRecord): Promise<MemorySessionRecord> {
    const db = await this.open();
    const value = await db.upsert<MemorySessionRecord>(
      new RecordId('memory_session', session.memory_handle),
    ).content(session as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<MemorySessionRecord>);
  }

  async listIntentRevisions(memoryHandle: string): Promise<IntentRevisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[IntentRevisionRecord[]]>(
      'SELECT intent_revision_id, memory_handle, project_id, revision, intent, source, status, created_at FROM intent_revision WHERE memory_handle = $memory_handle ORDER BY revision ASC',
      { memory_handle: memoryHandle },
    ).collect();
    return rows;
  }

  async putIntentRevision(
    session: MemorySessionRecord,
    revision: IntentRevisionRecord,
  ): Promise<void> {
    const db = await this.open();
    await db.query(
      'BEGIN TRANSACTION; CREATE ONLY $intent_id CONTENT $intent_data; UPSERT $session_id CONTENT $session_data; COMMIT TRANSACTION;',
      {
        intent_id: new RecordId('intent_revision', revision.intent_revision_id),
        intent_data: revision,
        session_id: new RecordId('memory_session', session.memory_handle),
        session_data: session,
      },
    ).collect();
  }

  async listPlans(projectId: string): Promise<PlanRevisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[PlanRevisionRecord[]]>(
      'SELECT plan_revision_id, project_id, revision, title, body, change_reason, parent_revision_id, based_on_experiment_id, created_at FROM plan_revision WHERE project_id = $project_id ORDER BY revision ASC',
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async getPlan(planRevisionId: string): Promise<PlanRevisionRecord | undefined> {
    const db = await this.open();
    const value = await db.select<PlanRevisionRecord>(new RecordId('plan_revision', planRevisionId));
    return value ? withoutId(value as RecordWithId<PlanRevisionRecord>) : undefined;
  }

  async putPlan(project: ProjectRecord, plan: PlanRevisionRecord): Promise<void> {
    const db = await this.open();
    const nextProject = {
      ...project,
      active_plan_revision_id: plan.plan_revision_id,
      updated_at: plan.created_at,
    };
    await this.transaction(db, async (tx) => {
      await tx.create(new RecordId('plan_revision', plan.plan_revision_id))
        .content(plan as unknown as Record<string, unknown>);
      await tx.update(new RecordId('project', project.project_id)).merge({
        active_plan_revision_id: nextProject.active_plan_revision_id,
        updated_at: nextProject.updated_at,
      });
    });
  }

  async getExperiment(experimentId: string): Promise<ExperimentRunRecord | undefined> {
    const db = await this.open();
    const value = await db.select<ExperimentRunRecord>(new RecordId('experiment_run', experimentId));
    return value ? withoutId(value as RecordWithId<ExperimentRunRecord>) : undefined;
  }

  async putExperiment(experiment: ExperimentRunRecord): Promise<ExperimentRunRecord> {
    const db = await this.open();
    const value = await db.upsert<ExperimentRunRecord>(
      new RecordId('experiment_run', experiment.experiment_id),
    ).content(experiment as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<ExperimentRunRecord>);
  }

  async listExperiments(projectId: string): Promise<ExperimentRunRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[ExperimentRunRecord[]]>(
      'SELECT experiment_id, project_id, plan_revision_id, name, hypothesis, status, summary, metrics, artifacts, started_at, finished_at FROM experiment_run WHERE project_id = $project_id ORDER BY started_at ASC',
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async putDecision(decision: DecisionRecord): Promise<DecisionRecord> {
    const db = await this.open();
    const value = await db.create<DecisionRecord>(
      new RecordId('decision', decision.decision_id),
    ).content(decision as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<DecisionRecord>);
  }

  async getDecision(decisionId: string): Promise<DecisionRecord | undefined> {
    const db = await this.open();
    const value = await db.select<DecisionRecord>(new RecordId('decision', decisionId));
    return value ? withoutId(value as RecordWithId<DecisionRecord>) : undefined;
  }

  async listDecisions(projectId: string): Promise<DecisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[DecisionRecord[]]>(
      'SELECT decision_id, project_id, plan_revision_id, experiment_id, title, summary, created_at FROM decision WHERE project_id = $project_id ORDER BY created_at ASC',
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async putOntologyTerm(term: OntologyTermRecord): Promise<OntologyTermRecord> {
    const db = await this.open();
    const value = await db.upsert<OntologyTermRecord>(
      new RecordId('ontology_term', term.term_id),
    ).content(term as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<OntologyTermRecord>);
  }

  async getOntologyTerm(termId: string): Promise<OntologyTermRecord | undefined> {
    const db = await this.open();
    const value = await db.select<OntologyTermRecord>(new RecordId('ontology_term', termId));
    return value ? withoutId(value as RecordWithId<OntologyTermRecord>) : undefined;
  }

  async listOntologyTerms(projectId: string): Promise<OntologyTermRecord[]> {
    const db = await this.open();
    const rows = await db.select<OntologyTermRecord>(new Table('ontology_term'));
    return rows.map((row) => withoutId(row as RecordWithId<OntologyTermRecord>))
      .filter((row) => !row.project_id || row.project_id === projectId)
      .sort((a, b) => a.name.localeCompare(b.name) || a.version - b.version);
  }

  async findOntologyTerms(projectId: string, labels: string[]): Promise<OntologyTermRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[RecordWithId<OntologyTermRecord>[]]>(
      `SELECT * FROM ontology_term
       WHERE (project_id = $project OR project_id = NONE) AND status = 'active'
       AND (string::lowercase(name) IN $labels
         OR array::any(aliases, |$alias| string::lowercase($alias) IN $labels))
       ORDER BY name, version DESC LIMIT 12;`,
      { project: projectId, labels },
    ).collect();
    return rows.map((row) => withoutId(row));
  }

  async putOntologyRevision(
    prior: OntologyTermRecord | undefined,
    term: OntologyTermRecord,
    key?: KnowledgeWriteKey,
  ): Promise<OntologyTermRecord> {
    const db = await this.open();
    if (key) {
      return await this.transaction(db, async tx => {
        const existing = await this.knowledgeWriteReplay(tx, term.project_id ?? 'core', 'ontology', key);
        if (existing) return existing as OntologyTermRecord;
        const current = await tx.select<OntologyTermRecord>(new RecordId('ontology_term', term.term_id));
        if (current) {
          const { created_at: _currentTime, ...currentContent } = withoutId(current as RecordWithId<OntologyTermRecord>);
          const { created_at: _nextTime, ...nextContent } = term;
          if (stableJson(currentContent) !== stableJson(nextContent)) {
            throw new Error('ontology revision already exists; use supersedes_term_id to record a new definition or review');
          }
        }
        if (prior) await tx.update(new RecordId('ontology_term', prior.term_id)).merge({ status: 'superseded' });
        if (!current) await tx.create(new RecordId('ontology_term', term.term_id)).content(term as unknown as Record<string, unknown>);
        await this.putKnowledgeWriteReceipt(tx, term.project_id ?? 'core', 'ontology', term.term_id, key);
        return current ? withoutId(current as RecordWithId<OntologyTermRecord>) : term;
      });
    }
    if (!prior) {
      await this.putOntologyTerm(term);
      return term;
    }
    await db.query(
      `BEGIN TRANSACTION;
       UPDATE $prior_id CONTENT $prior_data;
       UPSERT $term_id CONTENT $term_data;
       COMMIT TRANSACTION;`,
      {
        prior_id: new RecordId('ontology_term', prior.term_id),
        prior_data: { ...prior, status: 'superseded' },
        term_id: new RecordId('ontology_term', term.term_id),
        term_data: term,
      },
    ).collect();
    return term;
  }

  async putEntity(entity: EntityRecord): Promise<EntityRecord> {
    const db = await this.open();
    const value = await db.upsert<EntityRecord>(new RecordId('entity', entity.entity_id))
      .content(entity as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<EntityRecord>);
  }

  async getEntity(entityId: string): Promise<EntityRecord | undefined> {
    const db = await this.open();
    const value = await db.select<EntityRecord>(new RecordId('entity', entityId));
    return value ? withoutId(value as RecordWithId<EntityRecord>) : undefined;
  }

  async listEntities(projectId: string): Promise<EntityRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[EntityRecord[]]>(
      `SELECT * OMIT id FROM entity
       WHERE project_id = $project_id ORDER BY canonical_name ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async listEntityAliases(projectId: string, normalizedAlias?: string): Promise<EntityAliasRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[EntityAliasRecord[]]>(
      `SELECT * OMIT id FROM entity_alias
       WHERE project_id = $project_id AND status = 'active'
         AND ($normalized_alias = NONE OR normalized_alias = $normalized_alias)
       ORDER BY alias ASC`,
      { project_id: projectId, normalized_alias: normalizedAlias },
    ).collect();
    return rows;
  }

  // An entity by its ID, or by a name that only one entity of the project has.
  async findEntity(projectId: string, idOrName: string): Promise<EntityRecord | undefined> {
    const entity = await this.getEntity(idOrName);
    if (entity) return entity.project_id === projectId ? entity : undefined;
    const [rows] = await (await this.open()).query<[EntityRecord[]]>(
      'SELECT * OMIT id FROM entity WHERE project_id = $project_id AND normalized_name = $name',
      { project_id: projectId, name: normalizeEntityName(idOrName) },
    ).collect();
    const active = rows.filter((row) => row.status !== 'merged');
    return active.length === 1 ? active[0] : undefined;
  }

  // Current facts about an entity, whether they name it by ID or by name.
  async listEntityAssertions(entity: EntityRecord): Promise<AssertionRecord[]> {
    const pages = await (await this.open()).query<AssertionRecord[][]>(
      [entity.entity_id, entity.canonical_name].map((_, n) => `SELECT * OMIT id FROM assertion WHERE project_id = $project_id AND subject = $s${n}`).join(';'),
      { project_id: entity.project_id, s0: entity.entity_id, s1: entity.canonical_name },
    ).collect();
    return pages.flat().filter((row) => row.status === 'suggested' || row.status === 'confirmed');
  }

  async putEntityAlias(alias: EntityAliasRecord): Promise<EntityAliasRecord> {
    const db = await this.open();
    const value = await db.upsert<EntityAliasRecord>(new RecordId('entity_alias', alias.alias_id))
      .content(alias as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<EntityAliasRecord>);
  }

  async putEntityOperation(input: {
    entities: EntityRecord[];
    endedAliases: EntityAliasRecord[];
    aliases: EntityAliasRecord[];
    operation: EntityOperationRecord;
  }): Promise<EntityOperationRecord> {
    const db = await this.open();
    await this.transaction(db, async (tx) => {
      for (const entity of input.entities) {
        await tx.upsert(new RecordId('entity', entity.entity_id))
          .content(entity as unknown as Record<string, unknown>);
      }
      for (const alias of input.endedAliases) {
        await tx.upsert(new RecordId('entity_alias', alias.alias_id))
          .content(alias as unknown as Record<string, unknown>);
      }
      for (const alias of input.aliases) {
        await tx.create(new RecordId('entity_alias', alias.alias_id))
          .content(alias as unknown as Record<string, unknown>);
      }
      await tx.create(new RecordId('entity_operation', input.operation.operation_id))
        .content(input.operation as unknown as Record<string, unknown>);
    });
    return input.operation;
  }

  async entityCounts(projectId: string): Promise<{ entities: number; operations: number }> {
    const db = await this.open();
    const [entities, operations] = await db.query<[
      Array<{ count: number }>, Array<{ count: number }>,
    ]>(
      `SELECT count() AS count FROM entity
       WHERE project_id = $project_id AND status IN ['suggested', 'confirmed'] GROUP ALL;
       SELECT count() AS count FROM entity_operation
       WHERE project_id = $project_id GROUP ALL;`,
      { project_id: projectId },
    ).collect();
    return {
      entities: Number(entities[0]?.count ?? 0),
      operations: Number(operations[0]?.count ?? 0),
    };
  }

  async putEvidence(evidence: EvidenceRecord): Promise<EvidenceRecord> {
    const db = await this.open();
    const value = await db.create<EvidenceRecord>(
      new RecordId('evidence', evidence.evidence_id),
    ).content(evidence as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<EvidenceRecord>);
  }

  async getEvidence(evidenceId: string): Promise<EvidenceRecord | undefined> {
    const db = await this.open();
    const value = await db.select<EvidenceRecord>(new RecordId('evidence', evidenceId));
    return value ? withoutId(value as RecordWithId<EvidenceRecord>) : undefined;
  }

  async listEvidence(projectId: string): Promise<EvidenceRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[EvidenceRecord[]]>(
      `SELECT * OMIT id FROM evidence
       WHERE project_id = $project_id ORDER BY created_at ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async sourceBelongsToProject(
    projectId: string,
    sourceType: EvidenceRecord['source_type'],
    sourceId: string,
  ): Promise<boolean> {
    if (sourceType === 'manual') return true;
    if (sourceType === 'catalog') return Boolean(await this.getCatalogRecord(projectId, sourceId, undefined, 0, 0));
    const db = await this.open();
    if (sourceType === 'document') {
      return Boolean(await db.select(new RecordId('project_document', `${projectId}_${sourceId}`)));
    }
    if (sourceType === 'experiment' || sourceType === 'decision') {
      const table = sourceType === 'experiment' ? 'experiment_run' : 'decision';
      const row = await db.select<Record<string, unknown>>(new RecordId(table, sourceId));
      return row?.project_id === projectId;
    }
    const [rows] = await db.query<[Array<{ entry_id: string }>]>(
      `SELECT entry_id FROM project_source_entry
       WHERE project_id = $project_id AND entry_id = $source_id`,
      { project_id: projectId, source_id: sourceId },
    ).collect();
    return rows.length > 0;
  }

  private async knowledgeWriteReplay(
    db: Surreal | SurrealTransaction, projectId: string, kind: KnowledgeWriteKind, key: KnowledgeWriteKey,
  ): Promise<AssertionRecord | OntologyTermRecord | undefined> {
    const receipt = await db.select<KnowledgeWriteReceipt>(
      catalogRecordId('knowledge_write_receipt', `${projectId}\0${kind}\0${key.key}`));
    if (!receipt) return undefined;
    if (receipt.project_id !== projectId || receipt.kind !== kind || receipt.request_hash !== key.request_hash) {
      throw new Error('idempotency key conflict: the key was already committed with different content');
    }
    const row = await db.select<AssertionRecord | OntologyTermRecord>(
      new RecordId(kind === 'assertion' ? 'assertion' : 'ontology_term', receipt.record_id));
    if (!row) throw new Error('idempotency receipt points to a missing knowledge record');
    return withoutId(row as RecordWithId<AssertionRecord | OntologyTermRecord>);
  }

  private async putKnowledgeWriteReceipt(
    tx: SurrealTransaction, projectId: string, kind: KnowledgeWriteKind, recordId: string, key: KnowledgeWriteKey,
  ): Promise<void> {
    await tx.create(catalogRecordId('knowledge_write_receipt', `${projectId}\0${kind}\0${key.key}`))
      .content({ project_id: projectId, kind, record_id: recordId, request_hash: key.request_hash });
  }

  async getKnowledgeWrite(projectId: string, kind: KnowledgeWriteKind, key: KnowledgeWriteKey) {
    return await this.knowledgeWriteReplay(await this.open(), projectId, kind, key);
  }

  async putAssertion(assertion: AssertionRecord, evidence: EvidenceRecord[] = [], key?: KnowledgeWriteKey): Promise<AssertionRecord> {
    const db = await this.open();
    if (evidence.length || key) {
      return await this.transaction(db, async tx => {
        if (key) {
          const existing = await this.knowledgeWriteReplay(tx, assertion.project_id, 'assertion', key);
          if (existing) return existing as AssertionRecord;
        }
        for (const row of evidence) {
          await tx.create(new RecordId('evidence', row.evidence_id)).content(row as unknown as Record<string, unknown>);
        }
        const value = await tx.create<AssertionRecord>(new RecordId('assertion', assertion.assertion_id))
          .content(assertion as unknown as Record<string, unknown>);
        if (key) await this.putKnowledgeWriteReceipt(tx, assertion.project_id, 'assertion', assertion.assertion_id, key);
        return withoutId(value as RecordWithId<AssertionRecord>);
      });
    }
    const value = await db.create<AssertionRecord>(
      new RecordId('assertion', assertion.assertion_id),
    ).content(assertion as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<AssertionRecord>);
  }

  async updateAssertion(assertion: AssertionRecord): Promise<AssertionRecord> {
    const db = await this.open();
    const value = await db.upsert<AssertionRecord>(
      new RecordId('assertion', assertion.assertion_id),
    ).content(assertion as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<AssertionRecord>);
  }

  async getAssertion(assertionId: string): Promise<AssertionRecord | undefined> {
    const db = await this.open();
    const value = await db.select<AssertionRecord>(new RecordId('assertion', assertionId));
    return value ? withoutId(value as RecordWithId<AssertionRecord>) : undefined;
  }

  async putAssertionCorrection(
    target: AssertionRecord,
    replacement: AssertionRecord,
    correction: AssertionCorrectionRecord,
  ): Promise<void> {
    const db = await this.open();
    await db.query(
      `BEGIN TRANSACTION;
       UPDATE $target_id CONTENT $target_data;
       CREATE ONLY $replacement_id CONTENT $replacement_data;
       CREATE ONLY $correction_id CONTENT $correction_data;
       COMMIT TRANSACTION;`,
      {
        target_id: new RecordId('assertion', target.assertion_id),
        target_data: target,
        replacement_id: new RecordId('assertion', replacement.assertion_id),
        replacement_data: replacement,
        correction_id: new RecordId('assertion_correction', correction.correction_id),
        correction_data: correction,
      },
    ).collect();
  }

  async assertionCounts(projectId: string): Promise<{ assertions: number; corrections: number }> {
    const db = await this.open();
    const [assertions, corrections] = await db.query<[
      Array<{ count: number }>, Array<{ count: number }>,
    ]>(
      `SELECT count() AS count FROM assertion
       WHERE project_id = $project_id AND status IN ['suggested', 'confirmed'] GROUP ALL;
       SELECT count() AS count FROM assertion_correction
       WHERE project_id = $project_id GROUP ALL;`,
      { project_id: projectId },
    ).collect();
    return {
      assertions: Number(assertions[0]?.count ?? 0),
      corrections: Number(corrections[0]?.count ?? 0),
    };
  }

  async getKnowledgeJob(jobId: string): Promise<KnowledgeJobRecord | undefined> {
    const db = await this.open();
    const value = await db.select<KnowledgeJobRecord>(new RecordId('knowledge_job', jobId));
    return value ? withoutId(value as RecordWithId<KnowledgeJobRecord>) : undefined;
  }

  async getKnowledgeJobByKey(jobKey: string): Promise<KnowledgeJobRecord | undefined> {
    const db = await this.open();
    const [rows] = await db.query<[KnowledgeJobRecord[]]>(
      'SELECT * OMIT id FROM knowledge_job WHERE job_key = $job_key LIMIT 1',
      { job_key: jobKey },
    ).collect();
    return rows[0];
  }

  async putKnowledgeJob(job: KnowledgeJobRecord): Promise<KnowledgeJobRecord> {
    const db = await this.open();
    const value = await db.upsert<KnowledgeJobRecord>(
      new RecordId('knowledge_job', job.job_id),
    ).content(job as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<KnowledgeJobRecord>);
  }

  // Unfinished jobs, and failed ones that are due for another try.
  async listPendingKnowledgeJobs(): Promise<KnowledgeJobRecord[]> {
    const db = await this.open();
    const lists = await db.query<[KnowledgeJobRecord[], KnowledgeJobRecord[], KnowledgeJobRecord[]]>(
      `SELECT * OMIT id FROM knowledge_job WHERE status = 'queued';
       SELECT * OMIT id FROM knowledge_job WHERE status = 'running';
       SELECT * OMIT id FROM knowledge_job WHERE status = 'failed' AND retry_at != NONE AND retry_at <= $now`,
      { now: new Date().toISOString() },
    ).collect();
    return lists.flat().sort((left, right) => left.created_at < right.created_at ? -1 : left.created_at > right.created_at ? 1 : 0);
  }

  // A forgotten project cannot be opened any more, so its unfinished jobs would stop every restart.
  async cancelForgottenJobs(): Promise<void> {
    const db = await this.open();
    const [forgotten] = await db.query<[string[]]>("SELECT VALUE project_id FROM project WHERE status = 'forgotten'").collect();
    if (!forgotten.length) return;
    for (const status of ['queued', 'running', 'failed']) await db.query(
      `UPDATE knowledge_job SET status = 'cancelled', cancel_reason = 'project forgotten', retry_at = NONE, updated_at = $now
       WHERE status = $status AND project_id IN $forgotten RETURN NONE`, { status, forgotten, now: new Date().toISOString() },
    ).collect();
  }

  async jobHealth(): Promise<Omit<JobHealth, 'observed_at'>> {
    const db = await this.open();
    const count = "(SELECT count() AS n FROM knowledge_job WHERE status = ";
    const [queued, running, failed, retrying, oldest] = await db.query<[number, number, number, number, string | undefined]>(
      `RETURN ${count}'queued' GROUP ALL)[0].n ?? 0; RETURN ${count}'running' GROUP ALL)[0].n ?? 0;
       RETURN ${count}'failed' GROUP ALL)[0].n ?? 0; RETURN ${count}'failed' AND retry_at != NONE GROUP ALL)[0].n ?? 0;
       RETURN (SELECT VALUE created_at FROM knowledge_job WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1)[0]`,
    ).collect();
    return { queued, running, retrying, failed: failed - retrying, ...(oldest ? { oldest_unfinished_at: oldest } : {}) };
  }

  // Stopped index jobs that can run again. Of several jobs for one record only the newest is returned, because a run always
  // indexes the current version.
  async listRequeueableJobs(statuses: Array<'cancelled' | 'failed'>, projectId?: string): Promise<KnowledgeJobRecord[]> {
    const db = await this.open();
    const newest = new Map<string, KnowledgeJobRecord>();
    for (const status of statuses) {
      const [rows] = await db.query<[KnowledgeJobRecord[]]>(
        `SELECT * OMIT id FROM knowledge_job WHERE status = $status AND kind = 'retrieval_index'
         AND cancel_reason != 'project forgotten' AND schema_version IN ['catalog-record-v1', 'capture-index-v1'] AND ($project_id = NONE OR project_id = $project_id)`,
        { status, project_id: projectId },
      ).collect();
      for (const row of rows) {
        // One pass covers every queued capture of a project.
        const key = row.schema_version === 'capture-index-v1' ? `${row.project_id}\0capture`
          : `${row.project_id}\0${row.affected_source_ids.join('\0')}`;
        const prior = newest.get(key);
        if (!prior || prior.created_at < row.created_at) newest.set(key, row);
      }
    }
    return [...newest.values()].sort((left, right) => left.created_at < right.created_at ? -1 : 1);
  }

  // Compact only: the current text of every record and page of the project is indexed now. Waiting jobs are done; failed,
  // cancelled and outdated ones have nothing left to tell and are deleted. Jobs that name a failed record stay as they are.
  async settleIndexJobs(projectId: string, sourceSnapshotId: string | undefined, codeReady: boolean, failedRecords: string[], before = '9999'): Promise<{ finished: number; removed: number }> {
    const db = await this.open(), now = new Date().toISOString(), failed = new Set(failedRecords);
    const [jobs] = await db.query<[Array<Pick<KnowledgeJobRecord, 'job_id' | 'kind' | 'status' | 'schema_version' | 'source_hash' | 'affected_source_ids'> & { id: RecordId }>]>(
      `SELECT id, job_id, kind, status, schema_version, source_hash, affected_source_ids FROM knowledge_job
       WHERE project_id = $project_id AND status != 'done' AND created_at < $before`, { project_id: projectId, before },
    ).collect();
    const done: RecordId[] = [], removed: RecordId[] = [], finished = new Set<string>();
    for (const job of jobs) {
      const record = ['catalog-record-v1', 'capture-index-v1'].includes(job.schema_version), current = job.source_hash === sourceSnapshotId;
      if (!['rebuild', 'retrieval_index', 'schema_link', 'graph_projection'].includes(job.kind)) continue;
      if (record ? job.affected_source_ids?.some(id => failed.has(id)) : job.kind === 'rebuild' && current && !codeReady) continue;
      if (record) finished.add(job.job_id);
      const waiting = job.status === 'queued' || job.status === 'running';
      (waiting && (record || (job.kind === 'rebuild' && current)) ? done : removed).push(job.id);
    }
    const [receipts] = finished.size ? await db.query<[Array<{ id: RecordId; index_job_id?: string }>]>(
      "SELECT id, index_job_id FROM operation_receipt WHERE project_id = $project_id AND index_state = 'queued'", { project_id: projectId },
    ).collect() : [[]];
    const updates: Array<[RecordId[], string]> = [
      [done, `UPDATE $ids SET status = 'done', error = NONE, retry_at = NONE, stalled_attempts = 0, revision = (revision ?? 1) + 1, updated_at = $now RETURN NONE`],
      [receipts.filter(row => row.index_job_id && finished.has(row.index_job_id)).map(row => row.id), `UPDATE $ids SET index_state = 'current' RETURN NONE`],
      [removed, 'DELETE $ids RETURN NONE'],
    ];
    for (const [ids, change] of updates) for (let index = 0; index < ids.length; index += 500) {
      await db.query(change, { ids: ids.slice(index, index + 500), now }).collect();
    }
    return { finished: done.length, removed: removed.length };
  }

  async latestKnowledgeJob(
    projectId: string,
    kind: KnowledgeJobRecord['kind'],
  ): Promise<KnowledgeJobRecord | undefined> {
    const db = await this.open();
    const [rows] = await db.query<[KnowledgeJobRecord[]]>(
      `SELECT * OMIT id FROM knowledge_job ${exp.legacyLanes() ? '' : 'WITH INDEX job_latest'}
       WHERE project_id = $project_id AND kind = $kind
       ORDER BY updated_at DESC LIMIT 1`,
      { project_id: projectId, kind },
    ).collect();
    return rows[0];
  }

  async markGraphDirty(projectId: string, marker: string): Promise<void> {
    const db = await this.open();
    await db.update(new RecordId('project', projectId)).merge({ graph_dirty_at: marker })
      .retry({ attempts: 5, retryable: isTransactionConflict });
  }

  async currentGraph(projectId: string): Promise<{ projection_id?: string; current: boolean }> {
    const project = await this.getProject(projectId);
    if (!project?.active_graph_projection_id) return { current: false };
    const sourceVersion = project.graph_dirty_at ?? project.updated_at;
    return {
      projection_id: project.active_graph_projection_id,
      current: sourceVersion === project.active_graph_dirty_at,
    };
  }

  async knowledgeJobCounts(projectId: string): Promise<Record<KnowledgeJobStatus, number>> {
    const db = await this.open();
    const [rows] = await db.query<[Array<{
      kind: KnowledgeJobRecord['kind'];
      status: KnowledgeJobStatus;
      updated_at: string;
    }>]>(
      `SELECT kind, status, updated_at FROM knowledge_job
       WHERE project_id = $project_id ORDER BY updated_at DESC`,
      { project_id: projectId },
    ).collect();
    const counts: Record<KnowledgeJobStatus, number> = {
      queued: 0,
      running: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
    };
    const current = new Map<KnowledgeJobRecord['kind'], KnowledgeJobStatus>();
    for (const row of rows) if (!current.has(row.kind)) current.set(row.kind, row.status);
    for (const status of current.values()) counts[status]++;
    return counts;
  }

  private async reconcileGraphProjectionStatuses(db: Surreal): Promise<void> {
    await this.transaction(db, async (tx) => {
      const [rows] = await tx.query<[Array<{ active_graph_projection_id?: string }>]>(
        `SELECT active_graph_projection_id FROM project
         WHERE (status = NONE OR status = 'active') AND active_graph_projection_id != NONE`,
      ).collect();
      const activeIds = [...new Set(rows
        .map((row) => row.active_graph_projection_id)
        .filter((value): value is string => Boolean(value)))];
      if (activeIds.length) {
        await tx.query(
          `UPDATE graph_projection SET status = 'active'
           WHERE projection_id IN $active_ids
             AND (status = NONE OR status != 'active')
             AND (payload_file != NONE OR payload_gzip != NONE)`,
          { active_ids: activeIds },
        ).collect();
        await tx.query(
          `UPDATE graph_projection SET status = 'superseded'
           WHERE status = 'active' AND projection_id NOT IN $active_ids`,
          { active_ids: activeIds },
        ).collect();
      } else {
        await tx.query(
          `UPDATE graph_projection SET status = 'superseded' WHERE status = 'active'`,
        ).collect();
      }
    });
  }

  private async pruneGraphProjections(db: Surreal): Promise<void> {
    const [projects] = await db.query<[Array<{ active_graph_projection_id?: string }>]>(
      `SELECT active_graph_projection_id FROM project
       WHERE (status = NONE OR status = 'active') AND active_graph_projection_id != NONE`,
    ).collect();
    const activeIds = new Set(projects
      .map((project) => project.active_graph_projection_id)
      .filter((value): value is string => Boolean(value)));
    const [projections] = await db.query<[Array<{
      projection_id: string;
      project_ids?: string[];
      payload_file?: string;
      created_at?: string;
    }>]>(
      `SELECT projection_id, project_ids, payload_file, created_at
       FROM graph_projection ORDER BY created_at DESC`,
    ).collect();
    const retained = new Map<string, number>();
    const graphRoot = resolve(this.root, 'graphs');
    for (const projection of projections) {
      if (activeIds.has(projection.projection_id)) continue;
      const projectIds = projection.project_ids ?? [];
      const keep = Boolean(projection.payload_file)
        && projectIds.some((projectId) => (retained.get(projectId) ?? 0) < 2);
      if (keep) {
        for (const projectId of projectIds) {
          retained.set(projectId, (retained.get(projectId) ?? 0) + 1);
        }
        continue;
      }
      if (projection.payload_file) {
        const payloadPath = resolve(graphRoot, projection.payload_file);
        if (payloadPath.startsWith(`${graphRoot}${sep}`)) await rm(payloadPath, { force: true });
      }
      if (!exp.stableSearchRows(this.compacted)) await db.query(
        'DELETE graph_search_node WHERE projection_id = $projection_id',
        { projection_id: projection.projection_id },
      ).collect();
      await db.delete(new RecordId('graph_projection', projection.projection_id));
    }
  }

  private async replaceGraphSearchNodes(
    db: Surreal, projection: GraphProjection, stable = exp.stableSearchRows(this.compacted), projectIds = projection.project_ids,
  ): Promise<void> {
    if (this.wordsInMemory) return;
    const included = new Set(projectIds);
    if (!stable) {
      await db.query(
        'DELETE graph_search_node WHERE projection_id = $projection_id',
        { projection_id: projection.projection_id },
      ).collect();
    }
    const currentRevisions = exp.currentRevisionsOnly()
      ? new Set(projection.edges.filter(edge => edge.type === 'CURRENT_REVISION').map(edge => edge.target))
      : undefined;
    const rows = projection.nodes.filter((node) => (
      node.project_id !== 'shared' && included.has(node.project_id) && (GRAPH_SEARCH_KINDS.has(node.kind) || (node as { searchable?: boolean }).searchable === true)
      && (!currentRevisions || !node.revision_id || currentRevisions.has(node.node_id))
    )).map((node) => {
      const text = exp.cleanSearchText()
        ? cleanIndexText(`${node.label}\n${node.text?.slice(0, 2_000) ?? ''}`)
        : `${node.label}\n${node.text?.slice(0, 2_000) ?? ''}\n${node.source_id ?? ''}`;
      const key = stable ? `${node.project_id}\0${node.node_id}` : `${projection.projection_id}\0${node.node_id}`;
      return {
        id: new RecordId('graph_search_node', createHash('sha256').update(key).digest('hex')),
        projection_id: projection.projection_id,
        project_id: node.project_id,
        node_id: node.node_id,
        kind: node.kind,
        index_version: 'catalog-v2',
        text,
        ...(stable ? { text_hash: createHash('sha256').update(`${node.kind}\0${text}`).digest('hex') } : {}),
      };
    });
    let pending = rows;
    if (stable) {
      const [existing] = await db.query<[Array<{ id: RecordId; text_hash?: string }>]>(
        `SELECT id, text_hash FROM graph_search_node WHERE ${projectIds.map((_, n) => `project_id = $p${n}`).join(' OR ') || 'false'}`,
        Object.fromEntries(projectIds.map((id, n) => [`p${n}`, id])),
      ).collect();
      const previous = new Map(existing.map(row => [String(row.id.id), row.text_hash]));
      const wanted = new Set(rows.map(row => String(row.id.id)));
      pending = rows.filter(row => previous.get(String(row.id.id)) !== row.text_hash);
      const stale = [
        ...existing.filter(row => !wanted.has(String(row.id.id))).map(row => row.id),
        ...pending.filter(row => previous.has(String(row.id.id))).map(row => row.id),
      ];
      for (let index = 0; index < stale.length; index += 1_000) {
        await db.query('DELETE $ids', { ids: stale.slice(index, index + 1_000) }).collect();
      }
      this.lastSearchRowWrites = { written: pending.length, deleted: stale.length, total: rows.length };
    }
    for (let index = 0; index < pending.length; index += 1_000) {
      await db.insert(new Table('graph_search_node'), pending.slice(index, index + 1_000));
    }
  }

  // Compact only: old graphs can be built again from the records, so only the graph in use of every project stays.
  async dropOldGraphs(): Promise<number> {
    const db = await this.open();
    const [active, graphs] = await db.query<[string[], Array<{ id: RecordId; projection_id: string; payload_file?: string }>]>(
      `SELECT VALUE active_graph_projection_id FROM project WHERE active_graph_projection_id != NONE;
       SELECT id, projection_id, payload_file FROM graph_projection`,
    ).collect();
    const old = graphs.filter(row => !active.includes(row.projection_id));
    if (old.length) await db.query('DELETE $ids RETURN NONE', { ids: old.map(row => row.id) }).collect();
    for (const row of old) if (row.payload_file) await rm(resolve(this.root, 'graphs', row.payload_file), { force: true });
    return old.length;
  }

  async archivedJobSources(job: KnowledgeJobRecord): Promise<string[]> {
    const name = job.affected_sources_archive;
    if (!name) return job.affected_source_ids;
    if (this.jobArchive?.name !== name) this.jobArchive = { name, sources: readJobSourceArchive(this.root, name) };
    const sources = (await this.jobArchive.sources)(job.job_id);
    if (!sources) throw new Error(`job source archive ${name} has no entry for ${job.job_id}`);
    return sources;
  }

  lastSearchRowWrites?: { written: number; deleted: number; total: number };

  private async readGraphPayload(
    db: Surreal,
    projectionId: string,
    record: Record<string, unknown>,
  ): Promise<GraphArtifact> {
    let compressed: Buffer;
    if (typeof record.payload_file === 'string') {
      compressed = await readFile(resolve(this.root, 'graphs', record.payload_file));
      if (typeof record.payload_sha256 === 'string'
        && createHash('sha256').update(compressed).digest('hex') !== record.payload_sha256) {
        throw new Error('graph payload checksum mismatch');
      }
    } else if (typeof record.payload_gzip === 'string') {
      compressed = Buffer.from(record.payload_gzip, 'base64');
    } else {
      throw new Error('graph payload missing');
    }
    return JSON.parse(gunzipSync(compressed).toString('utf8')) as GraphArtifact;
  }

  async publishGraphProjection(
    projection: GraphProjection,
    analysis: GraphAnalysis,
  ): Promise<{ reused: boolean }> {
    const db = await this.open();
    const projectionId = new RecordId('graph_projection', projection.projection_id);
    const existing = await db.select<Record<string, unknown>>(projectionId);
    const reusable = existing
      ? await this.readGraphPayload(db, projection.projection_id, existing).then(
        () => true,
        () => false,
      )
      : false;
    if (reusable) {
      await this.replaceGraphSearchNodes(db, projection);
      for (const projectId of projection.project_ids) {
        await db.update(new RecordId('project', projectId)).merge({
          active_graph_projection_id: projection.projection_id,
          active_graph_dirty_at: projection.source_versions[projectId],
        });
      }
      await this.reconcileGraphProjectionStatuses(db);
      await this.pruneGraphProjections(db);
      return { reused: true };
    }
    const payload = gzipSync(Buffer.from(JSON.stringify({ projection, analysis })), { level: 1 });
    const payloadSha256 = createHash('sha256').update(payload).digest('hex');
    const payloadFile = `${projection.projection_id}-${payloadSha256}.json.gz`;
    const graphRoot = resolve(this.root, 'graphs');
    const payloadPath = resolve(graphRoot, payloadFile);
    const temporaryPath = `${payloadPath}.${process.pid}.${Date.now()}.tmp`;
    await mkdir(graphRoot, { recursive: true });
    let payloadPresent = false;
    try {
      const currentPayload = await readFile(payloadPath);
      payloadPresent = createHash('sha256').update(currentPayload).digest('hex') === payloadSha256;
      if (!payloadPresent) throw new Error('graph payload file checksum mismatch');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    if (!payloadPresent) {
      try {
        await writeFile(temporaryPath, payload);
        await rename(temporaryPath, payloadPath);
      } finally {
        await rm(temporaryPath, { force: true });
      }
    }
    await db.upsert(projectionId).content({
      projection_id: projection.projection_id,
      schema_version: projection.schema_version,
      source_hash: projection.source_hash,
      project_ids: projection.project_ids,
      status: 'indexing',
      node_count: projection.nodes.length,
      edge_count: projection.edges.length,
      engine: analysis.engine,
      payload_file: payloadFile,
      payload_bytes: payload.length,
      payload_sha256: payloadSha256,
      created_at: new Date().toISOString(),
    });
    const activatedAt = new Date().toISOString();
    await this.transaction(db, async (tx) => {
      await tx.update(projectionId).merge({
        status: 'active',
        activated_at: activatedAt,
        elapsed_ms: analysis.elapsed_ms,
        component_count: analysis.component_count,
        strongly_connected_component_count: analysis.strongly_connected_component_count,
        community_count: analysis.community_count,
      });
      for (const projectId of projection.project_ids) {
        await tx.update(new RecordId('project', projectId)).merge({
          active_graph_projection_id: projection.projection_id,
          active_graph_dirty_at: projection.source_versions[projectId],
        });
      }
    });
    await this.replaceGraphSearchNodes(db, projection);
    await this.reconcileGraphProjectionStatuses(db);
    await this.pruneGraphProjections(db);
    return { reused: false };
  }

  async loadGraphArtifact(
    projectionId: string,
    requireActive = true,
  ): Promise<GraphArtifact | undefined> {
    const db = await this.open();
    const value = await db.select<Record<string, unknown>>(
      new RecordId('graph_projection', projectionId),
    );
    if (!value || (requireActive && value.status !== 'active')) return undefined;
    return await this.readGraphPayload(db, projectionId, value);
  }

  async validateGraphArtifact(projectionId: string, requireActive = true): Promise<boolean> {
    const db = await this.open();
    const value = await db.select<Record<string, unknown>>(
      new RecordId('graph_projection', projectionId),
    );
    if (!value || (requireActive && value.status !== 'active')) return false;
    try {
      if (typeof value.payload_file === 'string' && typeof value.payload_sha256 === 'string') {
        const payload = await readFile(resolve(this.root, 'graphs', value.payload_file));
        return createHash('sha256').update(payload).digest('hex') === value.payload_sha256;
      }
      await this.readGraphPayload(db, projectionId, value);
      return true;
    } catch {
      return false;
    }
  }

  async searchGraphSeeds(
    projectIds: string[],
    queries: string[],
    limit: number,
  ): Promise<GraphSearchSeed[]> {
    if (!projectIds.length || !queries.length) return [];
    const db = await this.open();
    const [projects] = await db.query<[Array<{
      project_id: string;
      active_graph_projection_id?: string;
    }>]>(
      `SELECT project_id, active_graph_projection_id FROM project
       WHERE project_id IN $project_ids AND active_graph_projection_id != NONE`,
      { project_ids: projectIds },
    ).collect();
    const active = new Map(projects.flatMap((project) => project.active_graph_projection_id
      ? [[project.project_id, project.active_graph_projection_id] as const]
      : []));
    const projectionIds = [...new Set(active.values())];
    if (!projectionIds.length) return [];
    const ranked = new Map<string, GraphSearchSeed>();
    const stable = exp.stableSearchRows(this.compacted);
    for (const rawQuery of queries) {
      const query = exp.cleanSearchText() ? cleanIndexText(rawQuery) : rawQuery;
      if (!query) continue;
      const [rows] = await db.query<[Array<{
        projection_id: string;
        project_id: string;
        node_id: string;
        score: number;
      }>]>(
        `SELECT projection_id, project_id, node_id, search::score(0) AS score
         FROM graph_search_node
         WHERE project_id IN $project_ids ${stable ? '' : 'AND projection_id IN $projection_ids'}
           AND text ${exp.ftMatch('graph')} $query
         ORDER BY score DESC LIMIT $limit`,
        { project_ids: projectIds, projection_ids: projectionIds, query, limit },
      ).collect();
      rows.forEach((row, index) => {
        if (stable) row.projection_id = active.get(row.project_id) ?? row.projection_id;
        if (active.get(row.project_id) !== row.projection_id) return;
        const key = `${row.projection_id}\0${row.node_id}`;
        const contribution = 1 / (60 + index + 1);
        const prior = ranked.get(key);
        ranked.set(key, { ...row, score: (prior?.score ?? 0) + contribution });
      });
    }
    return [...ranked.values()].sort((a, b) => b.score - a.score || a.node_id.localeCompare(b.node_id))
      .slice(0, limit);
  }

  async documentVectors(projectId: string): Promise<Array<{ source_id: string; embedding: number[] }>> {
    const db = await this.open();
    const [rows] = await db.query<[Array<{ source_id: string; embedding: number[] }>]>(
      "SELECT source_id, embedding FROM retrieval_vector WHERE project_id = $project_id AND source_family = 'document'",
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async ensureGraphSearchIndexes(projectIds: string[]): Promise<number> {
    if (!projectIds.length) return 0;
    const db = await this.open();
    const [projects] = await db.query<[Array<{ active_graph_projection_id?: string }>]>(
      `SELECT active_graph_projection_id FROM project
       WHERE project_id IN $project_ids AND active_graph_projection_id != NONE`,
      { project_ids: projectIds },
    ).collect();
    const projectionIds = [...new Set(projects.flatMap((project) => (
      project.active_graph_projection_id ? [project.active_graph_projection_id] : []
    )))];
    let indexed = 0;
    for (const projectionId of projectionIds) {
      const [counts] = await db.query<[Array<{ count: number }>]>(
        exp.stableSearchRows(this.compacted)
          ? `SELECT count() AS count FROM graph_search_node WHERE project_id IN (SELECT VALUE project_id FROM project
             WHERE active_graph_projection_id = $projection_id) GROUP ALL`
          : "SELECT count() AS count FROM graph_search_node WHERE projection_id = $projection_id AND index_version = 'catalog-v2' GROUP ALL",
        { projection_id: projectionId },
      ).collect();
      if (Number(counts[0]?.count ?? 0) > 0) continue;
      const artifact = await this.loadGraphArtifact(projectionId);
      if (!artifact) continue;
      await this.replaceGraphSearchNodes(db, artifact.projection);
      indexed++;
    }
    return indexed;
  }

  async linkedProjectIds(seedProjectIds: string[], scopeProjectIds: string[], limit: number): Promise<string[]> {
    if (!seedProjectIds.length || !scopeProjectIds.length || limit < 1) return [];
    const db = await this.open();
    const [aliases] = await db.query<[Array<{
      project_id: string;
      entity_id: string;
      alias: string;
      normalized_alias: string;
      source: string;
      status: string;
    }>]>(
      `SELECT project_id, entity_id, alias, normalized_alias, source, status
       FROM entity_alias WHERE project_id IN $project_ids AND status = 'active'`,
      { project_ids: scopeProjectIds },
    ).collect();
    const stable = aliases.filter((alias) => alias.source === 'explicit'
      || /^https?:\/\//i.test(alias.alias)
      || /^(?:doi:|arxiv:|pmid:|pmcid:|s2:|scholar:|github:|10\.\d{4,9}\/)/i.test(alias.alias));
    const seedAliases = new Set(stable.filter((alias) => seedProjectIds.includes(alias.project_id))
      .map((alias) => alias.normalized_alias));
    const scores = new Map<string, number>();
    for (const alias of stable) {
      if (seedProjectIds.includes(alias.project_id) || !seedAliases.has(alias.normalized_alias)) continue;
      scores.set(alias.project_id, (scores.get(alias.project_id) ?? 0) + 1);
    }
    return [...scores].sort(([a, left], [b, right]) => right - left || a.localeCompare(b))
      .slice(0, limit).map(([projectId]) => projectId);
  }

  async searchMemorySeedProjects(
    projectIds: string[],
    queries: string[],
    limit: number,
  ): Promise<string[]> {
    if (!projectIds.length || !queries.length) return [];
    const db = await this.open();
    const [plans, experiments, decisions, intents, entities, assertions] = await db.query<[
      Array<{ project_id: string; title?: string; body?: string }>,
      Array<{ project_id: string; name?: string; hypothesis?: string; summary?: string }>,
      Array<{ project_id: string; title?: string; summary?: string }>,
      Array<{ project_id: string; intent?: string }>,
      Array<{ project_id: string; canonical_name?: string; kind?: string }>,
      Array<{ project_id: string; subject?: string; predicate?: string; object?: string; value?: unknown }>,
    ]>(
      `SELECT project_id, title, body FROM plan_revision WHERE project_id IN $project_ids;
       SELECT project_id, name, hypothesis, summary FROM experiment_run WHERE project_id IN $project_ids;
       SELECT project_id, title, summary FROM decision WHERE project_id IN $project_ids;
       SELECT project_id, intent FROM intent_revision WHERE project_id IN $project_ids;
       SELECT project_id, canonical_name, kind FROM entity WHERE project_id IN $project_ids;
       SELECT project_id, subject, predicate, object, value FROM assertion
       WHERE project_id IN $project_ids AND status IN ['suggested', 'confirmed'];`,
      { project_ids: projectIds },
    ).collect();
    const terms = queries.map((query) => query.toLocaleLowerCase()
      .match(/[\p{L}\p{N}_-]{2,}/gu) ?? []).filter((tokens) => tokens.length);
    const scores = new Map<string, number>();
    for (const row of [...plans, ...experiments, ...decisions, ...intents, ...entities, ...assertions]) {
      const text = Object.entries(row).filter(([key]) => key !== 'project_id')
        .map(([, value]) => typeof value === 'string' || typeof value === 'number' ? String(value) : '')
        .join(' ').toLocaleLowerCase();
      const score = Math.max(0, ...terms.map((tokens) => (
        tokens.reduce((sum, term) => sum + (text.includes(term) ? 1 : 0), 0) / tokens.length
      )));
      if (score > 0) scores.set(row.project_id, Math.max(scores.get(row.project_id) ?? 0, score));
    }
    return [...scores].sort(([a, left], [b, right]) => right - left || a.localeCompare(b))
      .slice(0, limit).map(([projectId]) => projectId);
  }

  async replaceCodeStructure(
    projectId: string,
    snapshotId: string,
    symbols: CodeSymbolRecord[],
    relations: CodeRelationRecord[],
  ): Promise<void> {
    const db = await this.open();
    for (let index = 0; index < symbols.length; index += 1_000) {
      await db.insert(new Table('code_symbol'), symbols.slice(index, index + 1_000).map((symbol) => ({
        id: new RecordId('code_symbol', `${snapshotId}_${symbol.symbol_id}`),
        ...symbol,
        snapshot_id: snapshotId,
      }))).ignore();
    }
    for (let index = 0; index < relations.length; index += 1_000) {
      await db.insert(new Table('code_relation'), relations.slice(index, index + 1_000).map((relation) => ({
        id: new RecordId('code_relation', `${snapshotId}_${relation.relation_id}`),
        ...relation,
        snapshot_id: snapshotId,
      }))).ignore();
    }
    await db.update(new RecordId('project', projectId)).merge({
      active_code_snapshot_id: snapshotId,
      code_prune_pending: true,
      updated_at: new Date().toISOString(),
    });
  }

  async replaceFunctionCards(projectId: string, snapshotId: string, cards: FunctionCard[]): Promise<void> {
    const db = await this.open();
    for (let index = 0; index < cards.length; index += 500) {
      await db.insert<Record<string, unknown>>(new Table('code_card'), cards.slice(index, index + 500).map((card) => ({
        id: new RecordId('code_card', `${snapshotId}_${card.entry_id}_${card.start_line}_${card.name}`.slice(0, 400)),
        ...card, project_id: projectId, snapshot_id: snapshotId,
      }))).ignore();
    }
  }

  async completeFunctionCards(projectId: string, snapshotId: string): Promise<void> {
    const db = await this.open();
    await db.update(new RecordId('project', projectId)).merge({ function_cards_snapshot_id: snapshotId });
  }

  async listFunctionCards(projectId: string): Promise<{ snapshot_id: string; cards: FunctionCard[] } | undefined> {
    const db = await this.open();
    const snapshotId = (await this.getProject(projectId))?.function_cards_snapshot_id;
    if (!snapshotId) return undefined;
    const [cards] = await db.query<[FunctionCard[]]>(
      'SELECT entry_id, path, name, start_line, end_line, span_start, span_end, content_hash, clone, text FROM code_card WHERE project_id = $project_id AND snapshot_id = $snapshot_id',
      { project_id: projectId, snapshot_id: snapshotId },
    ).collect();
    cards.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : left.start_line - right.start_line);
    return { snapshot_id: snapshotId, cards };
  }

  // Word matching of a project's documents.
  async searchDocumentWords(projectId: string, words: string[][], limit: number, scope?: RetrievalScope): Promise<LocalSearchHit[]> {
    if (!words.length) return [];
    const best = await this.searchIndexes.searchDocuments(projectId, words, limit, scope && new Set(scope.document_ids));
    if (!best.length) return [];
    const [bodies] = await (await this.open()).query<[Array<{ document_id: string; chunk_index: number; title: string; url: string; content_hash?: string }>]>(
      'SELECT document_id, chunk_index, title, url, content_hash FROM $ids WHERE id != NONE', { ids: best.map(row => new RecordId('chunk', row.id)) },
    ).collect();
    const scores = new Map(best.map(row => [row.document_id, row.score]));
    return await this.hydrateRetrieval(bodies.map(row => ({
      item_id: `document:${row.document_id}:${row.chunk_index}`, project_id: projectId, source_id: row.document_id,
      content_hash: row.content_hash ?? '', title: row.title, url: row.url, score: scores.get(row.document_id)!, source_family: 'document' as const,
    })).sort((left, right) => right.score - left.score || (left.source_id < right.source_id ? -1 : 1)), 'bm25');
  }

  // The last complete set of function texts: it stays readable while the texts of a newer snapshot are being written.
  async searchFunctionCards(projectId: string, words: string[][], limit: number, scope?: RetrievalScope): Promise<LocalSearchHit[]> {
    const snapshot = (await this.getProject(projectId))?.function_cards_snapshot_id;
    if (!snapshot || !words.length) return [];
    const cards = await this.searchIndexes.searchFunctions(projectId, snapshot, words, limit,
      async () => (await this.listFunctionCards(projectId))?.cards ?? [], scope && new Set(scope.source_ids));
    const names = new Map(cards.map(card => [card.entry_id, card.name]));
    const hits = await this.hydrateRetrieval(cards.map(card => ({
      item_id: `function:${card.entry_id}:${card.start_line}`, project_id: projectId, source_family: 'code' as const, source_id: card.entry_id,
      title: card.path, url: `surf://projects/${projectId}/files/${card.entry_id}`, content_hash: card.content_hash ?? '',
      span_start: card.span_start, span_end: card.span_end, score: card.score,
    })), 'bm25');
    return hits.map(hit => names.get(hit.record_id!) === 'file' ? hit : { ...hit, title: `${hit.title} :: ${names.get(hit.record_id!)}` });
  }

  // The project keeps `code_prune_pending` until every row of older snapshots is gone, so an interrupted run continues later.
  async pruneCodeStructure(projectId: string, activeSnapshotId: string, stop: () => boolean = () => false): Promise<boolean> {
    const db = await this.open();
    for (const table of ['code_card', 'code_relation', 'code_symbol']) {
      if (stop()) return false;
      const [ids] = await db.query<[RecordId[]]>(
        `SELECT VALUE id FROM ${table} WHERE project_id = $project_id AND snapshot_id != $snapshot_id`,
        { project_id: projectId, snapshot_id: activeSnapshotId },
      ).collect();
      for (let index = 0; index < ids.length; index += 1_000) {
        if (stop()) return false;
        await db.query('DELETE $ids RETURN NONE', { ids: ids.slice(index, index + 1_000) }).collect();
      }
    }
    await db.update(new RecordId('project', projectId)).merge({ code_prune_pending: false });
    return true;
  }

  async listCodeSymbols(projectId: string): Promise<CodeSymbolRecord[]> {
    const db = await this.open();
    const project = await this.getProject(projectId);
    const snapshotId = project?.active_code_snapshot_id ?? project?.active_source_snapshot_id;
    if (!snapshotId) return [];
    const [rows] = await db.query<[CodeSymbolRecord[]]>(
      `SELECT * OMIT id, snapshot_id FROM code_symbol
       WHERE project_id = $project_id AND snapshot_id = $snapshot_id
       ORDER BY source_entry_id ASC, start_line ASC`,
      { project_id: projectId, snapshot_id: snapshotId },
    ).collect();
    return rows;
  }

  async listCodeRelations(projectId: string): Promise<CodeRelationRecord[]> {
    const db = await this.open();
    const project = await this.getProject(projectId);
    const snapshotId = project?.active_code_snapshot_id ?? project?.active_source_snapshot_id;
    if (!snapshotId) return [];
    const [rows] = await db.query<[CodeRelationRecord[]]>(
      `SELECT * OMIT id, snapshot_id FROM code_relation
       WHERE project_id = $project_id AND snapshot_id = $snapshot_id
       ORDER BY source_entry_id ASC, line ASC`,
      { project_id: projectId, snapshot_id: snapshotId },
    ).collect();
    return rows;
  }

  async upsertDocument(data: Record<string, unknown>): Promise<void> {
    const db = await this.open();
    await db.upsert(new RecordId('document', String(data.document_id))).merge(data);
  }

  async upsertMembership(data: Record<string, unknown>): Promise<void> {
    const db = await this.open();
    const id = `${data.project_id}_${data.document_id}`;
    const recordId = new RecordId('project_document', id);
    const existing = await db.select<Record<string, unknown>>(recordId);
    await db.upsert(recordId).merge({
      ...data,
      state: existing?.state === 'lexical_active' ? 'lexical_active' : data.state,
      added_at: existing?.added_at ?? data.added_at,
    });
    this.searchIndexes.documentTextChanged(String(data.project_id));
  }

  async replaceDocumentChunks(
    documentId: string,
    chunkSetId: string,
    chunks: Array<Record<string, unknown> & { chunk_id: string }>,
  ): Promise<void> {
    const db = await this.open();
    for (const chunk of chunks) {
      const { chunk_id, ...data } = chunk;
      await db.upsert(new RecordId('chunk', chunk_id)).content(data);
    }
    await db.query(
      `DELETE chunk WHERE document_id = $document_id
       AND (chunk_set_id = NONE OR chunk_set_id != $chunk_set_id)`,
      { document_id: documentId, chunk_set_id: chunkSetId },
    );
  }

  async stageDocumentChunks(
    chunks: Array<Record<string, unknown> & { chunk_id: string }>,
  ): Promise<void> {
    const db = await this.open();
    for (let index = 0; index < chunks.length; index += 50) {
      const rows = chunks.slice(index, index + 50).map(({ chunk_id, ...data }) => ({ id: new RecordId('chunk', chunk_id), data }));
      await db.query(UPSERT_ROWS, { rows }).collect();
    }
  }

  // The text version and record revision that search currently uses for a catalog document.
  async indexedCatalogVersion(projectId: string, documentId: string): Promise<{ chunk_set_id?: string; revision_id?: string } | undefined> {
    const db = await this.open();
    const [membership, document] = await Promise.all([
      db.select<Record<string, unknown>>(new RecordId('project_document', `${projectId}_${documentId}`)),
      db.select<Record<string, unknown>>(new RecordId('document', documentId)),
    ]);
    if (membership?.state !== 'lexical_active' || !document) return undefined;
    return { chunk_set_id: membership.active_chunk_set_id as string | undefined, revision_id: document.catalog_revision_id as string | undefined };
  }

  async publishDocumentChunkSet(
    document: Record<string, unknown> & { document_id: string },
    membership: Record<string, unknown> & { project_id: string; document_id: string },
    chunkSetId: string,
  ): Promise<void> {
    const db = await this.open();
    await this.transaction(db, async (tx) => {
      const { document_id: documentId, ...documentData } = document;
      await tx.upsert(new RecordId('document', documentId)).merge(documentData);
      const membershipId = new RecordId('project_document', `${membership.project_id}_${membership.document_id}`);
      const existing = await tx.select<Record<string, unknown>>(membershipId);
      await tx.upsert(membershipId).merge({
        ...membership,
        active_chunk_set_id: chunkSetId,
        content_hash: document.content_hash ?? chunkSetId,
        source_map_id: document.source_map_id ?? null,
        extraction_provenance: document.extraction_provenance ?? null,
        title: document.title ?? existing?.title ?? null,
        url: document.canonical_url ?? existing?.url ?? null,
        state: existing?.state === 'lexical_active' ? 'lexical_active' : membership.state,
        added_at: existing?.added_at ?? membership.added_at,
      });
      // Other projects and in-flight captures can still own older or staged sets.
    });
    this.searchIndexes.documentTextChanged(membership.project_id);
  }

  private exactRows(item: RetrievalIndexItem): Array<Record<string, unknown> & { id: RecordId }> {
    return [...new Set(item.exact_terms)].map((term) => ({
      id: new RecordId('retrieval_exact', createHash('sha256')
        .update(`${item.project_id}\0${item.item_id}\0${term}`).digest('hex')),
      item_id: item.item_id,
      project_id: item.project_id,
      source_family: item.source_family,
      source_id: item.source_id,
      title: item.title,
      url: item.url,
      content_hash: item.content_hash,
      normalized_term: term,
      span_start: item.span_start,
      span_end: item.span_end,
      role: item.role,
    }));
  }

  private vectorRow(
    item: RetrievalIndexItem,
    embeddingModel: string,
    embedding: number[],
  ): Record<string, unknown> & { id: RecordId } {
    validateEmbeddingBatch([embedding], 1);
    return {
      id: vectorId(item.project_id, item.item_id),
      item_id: item.item_id,
      project_id: item.project_id,
      source_family: item.source_family,
      source_id: item.source_id,
      title: item.title,
      url: item.url,
      content_hash: item.content_hash,
      embedding_model: embeddingModel,
      embedding,
      span_start: item.span_start,
      span_end: item.span_end,
      role: item.role,
    };
  }

  async upsertExactItem(item: RetrievalIndexItem): Promise<void> {
    const db = await this.open();
    await db.query(
      'DELETE retrieval_exact WHERE project_id = $project_id AND item_id = $item_id',
      { project_id: item.project_id, item_id: item.item_id },
    ).collect();
    const exact = this.exactRows(item);
    if (exact.length) await db.insert(new Table('retrieval_exact'), exact);
  }

  async upsertVectorItem(
    item: RetrievalIndexItem,
    embeddingModel: string,
    embedding: number[],
  ): Promise<void> {
    const db = await this.open();
    await db.query(
      'DELETE retrieval_vector WHERE project_id = $project_id AND item_id = $item_id',
      { project_id: item.project_id, item_id: item.item_id },
    ).collect();
    await db.insert(new Table('retrieval_vector'), [this.vectorRow(item, embeddingModel, embedding)]);
  }

  async removeRetrievalItem(projectId: string, itemId: string): Promise<void> {
    const db = await this.open();
    await db.query(
      `DELETE retrieval_exact WHERE project_id = $project_id AND item_id = $item_id;
       DELETE retrieval_vector WHERE project_id = $project_id AND item_id = $item_id;`,
      { project_id: projectId, item_id: itemId },
    ).collect();
  }

  async listRetrievalItemStates(
    projectId: string,
    sourceFamily: 'document' | 'code',
  ): Promise<RetrievalItemState[]> {
    const db = await this.open();
    const [rows] = await db.query<[RetrievalItemState[]]>(
      `SELECT * OMIT id FROM retrieval_item
       WHERE project_id = $project_id AND source_family = $source_family`,
      { project_id: projectId, source_family: sourceFamily },
    ).collect();
    return rows;
  }

  async planRetrievalItemDelta(
    projectId: string,
    sourceFamily: 'document' | 'code',
    items: RetrievalIndexItem[],
  ): Promise<RetrievalDeltaPlan> {
    const previousRows = await this.listRetrievalItemStates(projectId, sourceFamily);
    const previous = new Map(previousRows.map((row) => [row.item_id, row]));
    const next = new Map(items.map((item) => [item.item_id, item]));
    const inserted = items.filter((item) => !previous.has(item.item_id));
    const updated = items.filter((item) => {
      const prior = previous.get(item.item_id);
      return prior && stableJson({
        source_id: prior.source_id,
        content_hash: prior.content_hash,
        exact_terms: [...new Set(prior.exact_terms)].sort(),
        text_hash: prior.text_hash,
        span_start: prior.span_start,
        span_end: prior.span_end,
        role: prior.role,
        title: prior.title,
        url: prior.url,
      }) !== stableJson({
        source_id: item.source_id,
        content_hash: item.content_hash,
        exact_terms: [...new Set(item.exact_terms)].sort(),
        text_hash: createHash('sha256').update(item.text).digest('hex'),
        span_start: item.span_start,
        span_end: item.span_end,
        role: item.role,
        title: item.title,
        url: item.url,
      });
    });
    const removed = previousRows.filter((row) => !next.has(row.item_id));
    const changedItems = [...inserted, ...updated];
    return {
      inserted: inserted.length,
      updated: updated.length,
      removed: removed.length,
      unchanged: items.length - inserted.length - updated.length,
      changed_items: changedItems,
      removed_items: removed,
      previous_items: previousRows,
    };
  }

  // Writes an index change in bounded transactions. Each item is written whole, so readers see its old or its new state, and
  // an interrupted run leaves a smaller change for the next one. `onBatch` returns true to stop; the result is then false.
  async commitRetrievalGeneration(
    projectId: string,
    sourceFamily: 'document' | 'code',
    generation: string,
    plan: RetrievalDeltaPlan,
    vectorUpdates: Array<{ item: RetrievalIndexItem; embedding: number[] }> = [],
    embeddingModel?: string,
    pruneVectorItemIds: string[] = [],
    onBatch?: (done: number, total: number) => Promise<boolean>,
  ): Promise<boolean> {
    if (vectorUpdates.length && !embeddingModel) throw new Error('embedding model is required for vector updates');
    const db = await this.open();
    const previous = new Map(plan.previous_items.map((item) => [item.item_id, item]));
    const updates = new Map(vectorUpdates.map((entry) => [entry.item.item_id, entry]));
    const changed = new Set(plan.changed_items.map((item) => item.item_id));
    const exactId = (itemId: string, term: string) => new RecordId('retrieval_exact', createHash('sha256')
      .update(`${projectId}\0${itemId}\0${term}`).digest('hex'));
    const itemRowId = (itemId: string) => catalogRecordId('retrieval_item', `${projectId}\0${itemId}`);
    const embeddingHash = (embedding: number[]) => createHash('sha256')
      .update(Buffer.from(new Float32Array(embedding).buffer)).digest('hex');
    // Items whose text is unchanged but whose stored vector is missing or belongs to another model.
    const vectorOnly = vectorUpdates.filter(({ item }) => !changed.has(item.item_id));
    const total = plan.changed_items.length + vectorOnly.length + plan.removed_items.length + pruneVectorItemIds.length;
    let done = 0;
    const step = async (count: number): Promise<boolean> => {
      done += count;
      return await onBatch?.(done, total) === true;
    };

    for (const batch of boundedBatches(plan.changed_items, 200, (item) => item.exact_terms.length
      + (previous.get(item.item_id)?.exact_terms.length ?? 0), 2_000)) {
      const removedExact: RecordId[] = [], exact: UpsertRow[] = [], itemRows: UpsertRow[] = [];
      const vectors: UpsertRow[] = [], relabeled: typeof vectors = [], removedVectors: RecordId[] = [];
      for (const item of batch) {
        const prior = previous.get(item.item_id);
        const rows = this.exactRows(item);
        const kept = new Set(item.exact_terms);
        removedExact.push(...(prior?.exact_terms ?? []).filter((term) => !kept.has(term)).map((term) => exactId(item.item_id, term)));
        exact.push(...rows.map(({ id, ...data }) => ({ id, data })));
        const textHash = createHash('sha256').update(item.text).digest('hex');
        const vectorUpdate = updates.get(item.item_id);
        const reuseEmbedding = !vectorUpdate && prior?.text_hash === textHash && prior.embedding_model;
        let hash: string | undefined;
        if (vectorUpdate && embeddingModel) {
          const { id, ...data } = this.vectorRow(item, embeddingModel, vectorUpdate.embedding);
          vectors.push({ id, data });
          hash = embeddingHash(vectorUpdate.embedding);
        } else if (reuseEmbedding) {
          relabeled.push({ id: vectorId(projectId, item.item_id), data: {
            source_id: item.source_id,
            title: item.title,
            url: item.url,
            content_hash: item.content_hash,
            span_start: item.span_start,
            span_end: item.span_end,
            role: item.role,
          } });
          hash = prior.embedding_hash;
        } else if (prior?.embedding_model) removedVectors.push(vectorId(projectId, item.item_id));
        itemRows.push({ id: itemRowId(item.item_id), data: {
          item_id: item.item_id,
          project_id: projectId,
          source_family: sourceFamily,
          source_id: item.source_id,
          content_hash: item.content_hash,
          exact_terms: [...new Set(item.exact_terms)],
          text_hash: textHash,
          title: item.title,
          url: item.url,
          span_start: item.span_start,
          span_end: item.span_end,
          role: item.role,
          ...((vectorUpdate && embeddingModel) || reuseEmbedding ? {
            embedding_model: vectorUpdate ? embeddingModel : prior?.embedding_model,
            embedding_hash: hash,
          } : {}),
          generation,
        } });
      }
      await this.transaction(db, async (tx) => {
        const removed = [...removedExact, ...removedVectors];
        if (removed.length) await tx.query('DELETE $ids RETURN NONE', { ids: removed }).collect();
        await tx.query(UPSERT_ROWS, { rows: [...exact, ...itemRows, ...vectors] }).collect();
        if (relabeled.length) await tx.query('FOR $row IN $rows { UPDATE $row.id MERGE $row.data RETURN NONE }', { rows: relabeled }).collect();
      });
      if (await step(batch.length)) return false;
    }
    for (let index = 0; index < vectorOnly.length; index += 200) {
      const batch = vectorOnly.slice(index, index + 200);
      const vectors = batch.map(({ item, embedding }) => {
        const { id, ...data } = this.vectorRow(item, embeddingModel!, embedding);
        return { id, data };
      });
      const labels = batch.map(({ item, embedding }) => ({ id: itemRowId(item.item_id),
        data: { embedding_model: embeddingModel, embedding_hash: embeddingHash(embedding) } }));
      await this.transaction(db, async (tx) => {
        await tx.query(UPSERT_ROWS, { rows: vectors }).collect();
        await tx.query('FOR $row IN $rows { UPDATE $row.id MERGE $row.data RETURN NONE }', { rows: labels }).collect();
      });
      if (await step(batch.length)) return false;
    }
    for (const batch of boundedBatches(plan.removed_items, 500, (row) => row.exact_terms.length, 5_000)) {
      await db.query('DELETE $ids RETURN NONE', { ids: batch.flatMap((row) => [
        ...row.exact_terms.map((term) => exactId(row.item_id, term)), itemRowId(row.item_id), vectorId(projectId, row.item_id)]) }).collect();
      if (await step(batch.length)) return false;
    }
    for (let index = 0; index < pruneVectorItemIds.length; index += 500) {
      const batch = pruneVectorItemIds.slice(index, index + 500);
      await db.query('BEGIN; DELETE $vectors RETURN NONE; UPDATE $items MERGE { embedding_model: NULL, embedding_hash: NULL } RETURN NONE; COMMIT;',
        { vectors: batch.map((itemId) => vectorId(projectId, itemId)), items: batch.map(itemRowId) }).collect();
      if (await step(batch.length)) return false;
    }
    await this.publishRetrievalGeneration(projectId, sourceFamily, generation, {
      inserted: plan.inserted,
      updated: plan.updated,
      removed: plan.removed,
      unchanged: plan.unchanged,
    });
    return true;
  }

  // Stored vectors of these items whose text is still the same.
  async storedVectors(projectId: string, embeddingModel: string, items: RetrievalIndexItem[]): Promise<Map<string, number[]>> {
    const db = await this.open(), hashes = new Map(items.map((item) => [item.item_id, item.content_hash])), found = new Map<string, number[]>();
    for (let index = 0; index < items.length; index += 500) {
      const [rows] = await db.query<[Array<{ item_id: string; content_hash: string; embedding_model: string; embedding: number[] }>]>(
        'SELECT item_id, content_hash, embedding_model, embedding FROM $ids WHERE id != NONE',
        { ids: items.slice(index, index + 500).map((item) => vectorId(projectId, item.item_id)) },
      ).collect();
      for (const row of rows) if (row.embedding_model === embeddingModel && row.content_hash === hashes.get(row.item_id)) found.set(row.item_id, row.embedding);
    }
    return found;
  }

  // Compact only: vectors of documents that are not in the index any more.
  async dropLostVectors(projectId: string): Promise<number> {
    const known = new Set((await this.listRetrievalItemStates(projectId, 'document')).map((row) => row.item_id));
    const lost = (await this.listVectorItemIds(projectId, 'document')).filter((id) => !known.has(id)), db = await this.open();
    for (let index = 0; index < lost.length; index += 500) {
      await db.query('DELETE $ids RETURN NONE', { ids: lost.slice(index, index + 500).map((id) => vectorId(projectId, id)) }).collect();
    }
    return lost.length;
  }

  async listVectorItemIds(
    projectId: string,
    sourceFamily: 'document' | 'code',
  ): Promise<string[]> {
    const db = await this.open();
    const [rows] = await db.query<[Array<{ item_id: string }>]>(
      'SELECT item_id FROM retrieval_vector WHERE project_id = $project_id AND source_family = $source_family',
      { project_id: projectId, source_family: sourceFamily },
    ).collect();
    return rows.map((row) => row.item_id);
  }

  async publishRetrievalGeneration(
    projectId: string,
    sourceFamily: 'document' | 'code',
    generation: string,
    counts: RetrievalDeltaResult,
  ): Promise<void> {
    const db = await this.open();
    await db.upsert(catalogRecordId('retrieval_generation', `${projectId}\0${sourceFamily}`)).content({
      project_id: projectId,
      source_family: sourceFamily,
      generation,
      counts,
      published_at: new Date().toISOString(),
    });
  }

  async replaceExactItems(
    projectId: string,
    sourceFamily: 'document' | 'code',
    items: RetrievalIndexItem[],
  ): Promise<void> {
    const db = await this.open();
    await db.query(
      'DELETE retrieval_exact WHERE project_id = $project_id AND source_family = $source_family',
      { project_id: projectId, source_family: sourceFamily },
    ).collect();
    const exact = items.flatMap((item) => this.exactRows(item));
    for (let index = 0; index < exact.length; index += 250) {
      await db.insert(new Table('retrieval_exact'), exact.slice(index, index + 250));
    }
  }

  async replaceVectorItems(
    projectId: string,
    sourceFamily: 'document' | 'code',
    items: RetrievalIndexItem[],
    embeddingModel: string,
    embeddings: number[][],
  ): Promise<void> {
    if (items.length !== embeddings.length) throw new Error('retrieval item/vector count mismatch');
    const db = await this.open();
    await db.query(
      'DELETE retrieval_vector WHERE project_id = $project_id AND source_family = $source_family',
      { project_id: projectId, source_family: sourceFamily },
    ).collect();
    for (let index = 0; index < items.length; index += 100) {
      const rows = items.slice(index, index + 100).map((item, offset) => (
        this.vectorRow(item, embeddingModel, embeddings[index + offset])
      ));
      await db.insert(new Table('retrieval_vector'), rows);
    }
  }

  async cachedEmbeddings(cacheKeys: string[]): Promise<Map<string, number[]>> {
    if (!cacheKeys.length) return new Map();
    const db = await this.open();
    const rows: Array<{ cache_key: string; embedding: number[] }> = [];
    for (let index = 0; index < cacheKeys.length; index += 500) {
      const [batch] = await db.query<[Array<{ cache_key: string; embedding: number[] }>]>(
        'SELECT cache_key, embedding FROM $cache_records WHERE id != NONE',
        { cache_records: cacheKeys.slice(index, index + 500).map(key => new RecordId('embedding_cache', key)) },
      ).collect();
      rows.push(...batch);
    }
    return new Map(rows.map((row) => [row.cache_key, row.embedding]));
  }

  async putCachedEmbeddings(rows: Array<{ cache_key: string; embedding: number[] }>): Promise<void> {
    if (!rows.length) return;
    const db = await this.open();
    for (let index = 0; index < rows.length; index += 100) {
      const batch = rows.slice(index, index + 100).map((row) => ({
        id: new RecordId('embedding_cache', row.cache_key),
        ...row,
      }));
      await db.insert(new Table('embedding_cache'), batch).ignore();
    }
  }

  async createSearchEvent(data: Record<string, unknown>): Promise<void> {
    const db = await this.open();
    await db.create(new RecordId('search_event', String(data.search_event_id))).content(data);
  }

  async listRecentSearchEvents(projectId: string, limit = 50): Promise<SearchEventRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[SearchEventRecord[]]>(
      `SELECT * OMIT id FROM search_event
       WHERE project_id = $project_id ORDER BY observed_at DESC LIMIT $limit`,
      { project_id: projectId, limit },
    ).collect();
    return rows;
  }

  async createMetadataObservation(data: Record<string, unknown>): Promise<void> {
    const db = await this.open();
    await db.create(
      new RecordId('metadata_observation', String(data.metadata_observation_id)),
    ).content(data);
  }

  async getSourceSnapshot(snapshotId: string): Promise<ProjectSourceSnapshot | undefined> {
    const db = await this.open();
    const value = await db.select<ProjectSourceSnapshot>(
      new RecordId('project_source_snapshot', snapshotId),
    );
    return value ? withoutId(value as RecordWithId<ProjectSourceSnapshot>) : undefined;
  }

  async listProjectSourceSnapshots(projectId: string): Promise<ProjectSourceSnapshot[]> {
    const db = await this.open();
    const [rows] = await db.query<[ProjectSourceSnapshot[]]>(
      `SELECT * OMIT id FROM project_source_snapshot
       WHERE project_id = $project_id AND status = 'active' ORDER BY created_at ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async putSourceSnapshot(input: {
    project: ProjectRecord;
    snapshot: ProjectSourceSnapshot;
    entries: Array<Record<string, unknown> & { entry_id: string }>;
    bodies: Array<{ content_hash: string; text: string }>;
  }): Promise<{ reused: boolean; added: number; modified: number; removed: number }> {
    const db = await this.open();
    const snapshotId = new RecordId('project_source_snapshot', input.snapshot.snapshot_id);
    const existingSnapshot = await this.getSourceSnapshot(input.snapshot.snapshot_id);
    if (existingSnapshot && input.project.active_source_snapshot_id === input.snapshot.snapshot_id) {
      return {
        reused: true,
        added: 0,
        modified: 0,
        removed: 0,
      };
    }
    const [current] = await db.query<[Array<Record<string, unknown> & { entry_id: string }>]>(
      'SELECT * OMIT id FROM project_source_entry WHERE project_id = $project_id AND active = true',
      { project_id: input.project.project_id },
    ).collect();
    const before = new Map(current.map((entry) => [entry.entry_id, entry]));
    const after = new Map(input.entries.map((entry) => [entry.entry_id, { ...entry, active: true }]));
    const provisionalAdded = [...after.values()].filter((entry) => !before.has(entry.entry_id));
    const provisionalRemoved = [...before.values()].filter((entry) => !after.has(entry.entry_id));
    const uniqueByContentHash = (
      entries: Array<Record<string, unknown> & { entry_id: string }>,
    ): Map<string, Record<string, unknown> & { entry_id: string }> => {
      const grouped = new Map<string, Array<Record<string, unknown> & { entry_id: string }>>();
      for (const entry of entries) {
        const hash = typeof entry.source_hash === 'string' ? entry.source_hash
          : typeof entry.content_hash === 'string' ? entry.content_hash : undefined;
        if (!hash) continue;
        grouped.set(hash, [...(grouped.get(hash) ?? []), entry]);
      }
      return new Map([...grouped].flatMap(([hash, values]) => values.length === 1
        ? [[hash, values[0]]]
        : []));
    };
    const addedByHash = uniqueByContentHash(provisionalAdded);
    const removedByHash = uniqueByContentHash(provisionalRemoved);
    const movedFrom = new Map<string, Record<string, unknown> & { entry_id: string }>();
    const movedTo = new Map<string, Record<string, unknown> & { entry_id: string }>();
    for (const [hash, addedEntry] of addedByHash) {
      const removedEntry = removedByHash.get(hash);
      if (!removedEntry) continue;
      const oldRoot = String(removedEntry.root ?? '');
      const oldPath = String(removedEntry.path ?? '');
      const oldLocation = oldRoot ? `${oldRoot}/${oldPath}` : oldPath;
      addedEntry.aliases = [...new Set([
        ...((Array.isArray(addedEntry.aliases) ? addedEntry.aliases : []) as string[]),
        oldPath,
        oldLocation,
      ].filter(Boolean))];
      addedEntry.historical_locations = [...new Set([
        ...((Array.isArray(addedEntry.historical_locations)
          ? addedEntry.historical_locations : []) as string[]),
        oldLocation,
      ].filter(Boolean))];
      addedEntry.moved_from_entry_ids = [...new Set([
        ...((Array.isArray(addedEntry.moved_from_entry_ids)
          ? addedEntry.moved_from_entry_ids : []) as string[]),
        removedEntry.entry_id,
      ])];
      movedFrom.set(addedEntry.entry_id, removedEntry);
      movedTo.set(removedEntry.entry_id, addedEntry);
    }
    const signature = (entry: Record<string, unknown>): string => JSON.stringify({
      root: entry.root,
      path: entry.path,
      size: entry.size,
      modified_ms: entry.content_hash ? undefined : entry.modified_ms,
      kind: entry.kind,
      tracked: entry.tracked,
      entry_type: entry.entry_type,
      searchable: entry.searchable,
      sensitive: Boolean(entry.sensitive),
      unreadable: Boolean(entry.unreadable),
      content_hash: entry.content_hash,
      source_hash: entry.source_hash,
      parser_fingerprint: entry.parser_fingerprint,
      extraction_error: entry.extraction_error,
      experiment_key: entry.experiment_key,
      role: entry.role,
      aliases: entry.aliases,
      historical_locations: entry.historical_locations,
      moved_from_entry_ids: entry.moved_from_entry_ids,
    });
    const added = [...after.values()].filter((entry) => !before.has(entry.entry_id));
    const modified = [...after.values()].filter((entry) => {
      const previous = before.get(entry.entry_id);
      return previous && signature(previous) !== signature(entry);
    });
    const removed = [...before.values()].filter((entry) => !after.has(entry.entry_id));
    const pendingSnapshot = {
      ...input.snapshot,
      ...(input.project.active_source_snapshot_id
        ? { parent_snapshot_id: input.project.active_source_snapshot_id }
        : {}),
      added_count: added.length,
      modified_count: modified.length,
      removed_count: removed.length,
    };
    if (!existingSnapshot) {
      await db.create(snapshotId).content(pendingSnapshot as unknown as Record<string, unknown>);
    }
    for (let index = 0; index < input.bodies.length;) {
      const batch: Array<Record<string, unknown> & { id: RecordId }> = [];
      let bytes = 0;
      while (index < input.bodies.length && batch.length < 250) {
        const body = input.bodies[index];
        const size = Buffer.byteLength(body.text);
        if (batch.length && bytes + size > 4 * 1024 * 1024) break;
        batch.push({ id: new RecordId('source_body', body.content_hash), ...body });
        bytes += size;
        index++;
      }
      await db.insert(new Table('source_body'), batch).ignore();
    }
    const activatedAt = new Date().toISOString();
    const project = {
      ...input.project,
      active_source_snapshot_id: input.snapshot.snapshot_id,
      updated_at: activatedAt,
    };
    await this.transaction(db, async (tx) => {
      for (let index = 0; index < added.length; index += 200) {
        const batch = added.slice(index, index + 200).map((entry) => ({
          id: new RecordId('project_source_entry', `${input.project.project_id}_${entry.entry_id}`),
          ...entry,
          updated_snapshot_id: input.snapshot.snapshot_id,
        }));
        await tx.insert(new Table('project_source_entry'), batch);
      }
      for (const entry of modified) {
        await tx.upsert(new RecordId(
          'project_source_entry', `${input.project.project_id}_${entry.entry_id}`,
        )).content({ ...entry, updated_snapshot_id: input.snapshot.snapshot_id });
      }
      for (const entry of removed) {
        await tx.delete(new RecordId(
          'project_source_entry', `${input.project.project_id}_${entry.entry_id}`,
        ));
      }
      const changes: Array<{
        change: 'added' | 'modified' | 'removed';
        entry: Record<string, unknown> & { entry_id: string };
        before?: Record<string, unknown> & { entry_id: string };
      }> = [
        ...added.map((entry) => ({ change: 'added' as const, entry })),
        ...modified.map((entry) => ({
          change: 'modified' as const,
          entry,
          before: before.get(entry.entry_id),
        })),
        ...removed.map((entry) => ({ change: 'removed' as const, entry })),
      ];
      for (let index = 0; index < changes.length; index += 200) {
        const batch = changes.slice(index, index + 200).map((change) => ({
          id: new RecordId(
            'project_source_change',
            `${input.snapshot.snapshot_id}_${change.entry.entry_id}`,
          ),
          project_id: input.project.project_id,
          snapshot_id: input.snapshot.snapshot_id,
          entry_id: change.entry.entry_id,
          change: change.change,
          entry: change.entry,
          ...(change.before ? { before: change.before } : {}),
          ...(movedFrom.has(change.entry.entry_id)
            ? { moved_from_entry_id: movedFrom.get(change.entry.entry_id)!.entry_id }
            : {}),
          ...(movedTo.has(change.entry.entry_id)
            ? { moved_to_entry_id: movedTo.get(change.entry.entry_id)!.entry_id }
            : {}),
        }));
        await tx.insert(new Table('project_source_change'), batch).ignore();
      }
      await tx.update(snapshotId).merge({ status: 'active', activated_at: activatedAt });
      await tx.upsert(new RecordId('project', input.project.project_id)).content(project);
    });
    return { reused: false, added: added.length, modified: modified.length, removed: removed.length };
  }

  async putDocumentSourceMap(map: DocumentSourceMap): Promise<string> {
    if (!readDocumentSourceMap(map)) throw new Error('Invalid document source map');
    const id = createHash('sha256').update(JSON.stringify(map)).digest('hex');
    const db = await this.open();
    await db.upsert(new RecordId('document_source_map', id)).content({ ...map });
    return id;
  }

  async getDocumentSourceMap(id: string): Promise<DocumentSourceMap | undefined> {
    const db = await this.open();
    return readDocumentSourceMap(await db.select(new RecordId('document_source_map', id)));
  }

  private async documentSourceMaps(ids: Array<string | undefined>): Promise<Map<string, DocumentSourceMap>> {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    if (!unique.length) return new Map();
    const db = await this.open();
    const [rows] = await db.query<[Array<DocumentSourceMap & { map_id: string }>]>(
      'SELECT *, record::id(id) AS map_id FROM $map_records',
      { map_records: unique.map(id => new RecordId('document_source_map', id)) },
    ).collect();
    return new Map(rows.flatMap(row => {
      const map = readDocumentSourceMap(row);
      return map ? [[row.map_id, map] as const] : [];
    }));
  }

  private async documentPageRefs(id: string | undefined, text: string,
    page: { body: string; span: { start: number } }): Promise<DocumentSourceRefs | undefined> {
    if (!id || !page.body) return undefined;
    const map = await this.getDocumentSourceMap(id);
    const start = Buffer.from(text, 'utf8').subarray(0, page.span.start).toString('utf8').length;
    return documentSourceRefs(map, text, [{ start, end: start + page.body.length }]);
  }

  async listProjectSourceEntries(projectId: string): Promise<ProjectSourceEntryRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[ProjectSourceEntryRecord[]]>(
      `SELECT entry_id, project_id, root, path, kind, entry_type, searchable,
        size, modified_ms, tracked, sensitive, unreadable,
        content_hash, source_hash, parser_fingerprint, source_map_id, text_bytes, extraction_provenance,
        extraction_quality, extraction_error, quality_reason, experiment_key, role, aliases, historical_locations,
        moved_from_entry_ids, updated_snapshot_id
       FROM project_source_entry
       WHERE project_id = $project_id AND active = true ORDER BY root ASC, path ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async getProjectSourceRecord(
    projectId: string,
    entryId: string,
    bodyStart = 0,
    bodyBytes = 64 * 1024,
  ): Promise<SourceRecordReadback | undefined> {
    const db = await this.open();
    const selected = await db.select<ProjectSourceEntryRecord & { active?: boolean }>(
      new RecordId('project_source_entry', `${projectId}_${entryId}`),
    );
    if (!selected || selected.project_id !== projectId || selected.active !== true) return undefined;
    const { active: _active, ...entry } = selected;
    if (!entry.content_hash || !entry.searchable || entry.sensitive) return { source: true, entry };
    if (bodyBytes === 0) {
      const bodySize = entry.text_bytes ?? entry.size;
      const start = Math.max(0, Math.min(bodyStart, bodySize));
      return {
        source: true,
        entry,
        body_span: { start, end: start, total_bytes: bodySize },
        omitted_fields: ['body'],
      };
    }
    const [bodies] = await db.query<[Array<{ text: string }>]>(
      'SELECT text FROM source_body WHERE content_hash = $content_hash LIMIT 1',
      { content_hash: entry.content_hash },
    ).collect();
    if (!bodies[0]) return { source: true, entry };
    const page = utf8Page(bodies[0].text, bodyStart, bodyBytes);
    const refs = await this.documentPageRefs(entry.source_map_id, bodies[0].text, page);
    return {
      source: true,
      entry,
      body: page.body,
      body_span: page.span,
      ...(refs ? { source_refs: refs } : {}),
      ...(page.next !== undefined ? { next_body_offset: page.next } : {}),
    };
  }

  async getProjectEvidenceSource(projectId: string, recordId: string): Promise<{
    source_kind: 'source' | 'document'; title: string; url: string; text: string; source_map?: DocumentSourceMap;
  } | undefined> {
    const db = await this.open();
    const entry = await db.select<ProjectSourceEntryRecord & { active?: boolean }>(
      new RecordId('project_source_entry', `${projectId}_${recordId}`));
    if (entry?.project_id === projectId && entry.active === true) {
      if (!entry.searchable || entry.sensitive || !entry.content_hash) throw new Error('source is not eligible for focused search');
      const body = await db.select<{ text: string }>(new RecordId('source_body', entry.content_hash));
      if (!body || createHash('sha256').update(body.text).digest('hex') !== entry.content_hash) {
        throw new Error('source body is unavailable or changed; refresh the approved source before reading it');
      }
      return { source_kind: 'source', title: `${entry.root}/${entry.path}`,
        url: `surf://projects/${projectId}/files/${entry.entry_id}`, text: body.text,
        source_map: entry.source_map_id ? readDocumentSourceMap(await this.getDocumentSourceMap(entry.source_map_id), body.text) : undefined };
    }
    const membership = await db.select<{ project_id: string; document_id: string; state: string; active_chunk_set_id?: string;
      content_hash?: string; source_map_id?: string | null; title?: string; url?: string }>(
      new RecordId('project_document', `${projectId}_${recordId}`));
    if (!membership || membership.project_id !== projectId || membership.document_id !== recordId) return undefined;
    const document = await db.select<{ title?: string; canonical_url?: string; source_map_id?: string }>(new RecordId('document', recordId));
    if (!document) return undefined;
    const base = { source_kind: 'document' as const, title: membership.title ?? document.title ?? recordId,
      url: membership.url ?? document.canonical_url ?? '' };
    if (membership.state !== 'lexical_active') return { ...base, text: '' };
    const [chunks] = await db.query<[Array<{ chunk_index: number; text: string }>]>(
      `SELECT chunk_index, text FROM chunk WHERE document_id = $document_id
       AND chunk_set_id = ${membership.active_chunk_set_id ? '$chunk_set_id' : 'NONE'} ORDER BY chunk_index ASC`,
      { document_id: recordId, chunk_set_id: membership.active_chunk_set_id ?? null },
    ).collect();
    const text = chunks.map(chunk => chunk.text).join('');
    const contentHash = membership.content_hash ?? membership.active_chunk_set_id;
    if (contentHash && createHash('sha256').update(text).digest('hex') !== contentHash) {
      throw new Error('document snapshot changed or is incomplete; retry after capture finishes');
    }
    const mapId = membership.source_map_id === undefined ? document.source_map_id : membership.source_map_id;
    return { ...base, text,
      source_map: mapId ? readDocumentSourceMap(await this.getDocumentSourceMap(mapId), text) : undefined };
  }

  async listCodeSourceEntries(projectId: string, code = true): Promise<CodeSourceManifestEntry[]> {
    const db = await this.open();
    const [entries] = await db.query<[CodeSourceManifestEntry[]]>(
      `SELECT entry_id, path, root, tracked, size, content_hash FROM project_source_entry
       WHERE project_id = $project_id AND active = true AND searchable = true
         AND kind ${code ? '=' : '!='} 'source' AND content_hash != NONE`,
      { project_id: projectId },
    ).collect();
    const vendor = /(^|\/)(?:vendor|vendors|third_party|third-party|external|node_modules|llama[^/]*src)(\/|$)/i;
    entries.sort((a, b) => {
      const priority = (entry: typeof a): number => (
        entry.tracked || entry.root === 'repo'
          ? 0
          : vendor.test(entry.path.replace(/\\/g, '/')) ? 2 : 1
      );
      return priority(a) - priority(b) || a.path.localeCompare(b.path)
        || a.entry_id.localeCompare(b.entry_id);
    });
    return entries;
  }

  async loadCodeSourceBodies(entries: CodeSourceManifestEntry[]): Promise<Array<{
    source_entry_id: string;
    path: string;
    text: string;
    root: string;
    tracked: boolean;
    content_hash: string;
  }>> {
    const bodies = await this.fetchSourceBodies([...new Set(entries.map((entry) => entry.content_hash))]);
    const texts = new Map(bodies.map((body) => [body.content_hash, body.text]));
    return entries.flatMap((entry) => {
      const text = texts.get(entry.content_hash);
      return text === undefined ? [] : [{
        source_entry_id: entry.entry_id,
        path: entry.path,
        text,
        root: entry.root,
        tracked: entry.tracked,
        content_hash: entry.content_hash,
      }];
    });
  }

  async listCodeSourceBodies(projectId: string): Promise<{
    sources: Array<{
      source_entry_id: string;
      path: string;
      text: string;
      root: string;
      tracked: boolean;
    }>;
    deferred: number;
  }> {
    const entries = await this.listCodeSourceEntries(projectId);
    const sources = await this.loadCodeSourceBodies(entries);
    return { sources, deferred: entries.length - sources.length };
  }

  async listProjectSourceBodies(projectId: string): Promise<Array<{
    entry_id: string;
    path: string;
    root: string;
    content_hash: string;
    text: string;
    role?: ProjectSourceEntryRecord['role'];
    aliases?: string[];
  }>> {
    const db = await this.open();
    const [entries] = await db.query<[Array<{
      entry_id: string;
      path: string;
      root: string;
      content_hash: string;
      role?: ProjectSourceEntryRecord['role'];
      aliases?: string[];
    }>]>(
      `SELECT entry_id, path, root, content_hash, role, aliases FROM project_source_entry
       WHERE project_id = $project_id AND active = true AND searchable = true
         AND content_hash != NONE ORDER BY root ASC, path ASC`,
      { project_id: projectId },
    ).collect();
    const bodies = await this.readSourceBodies([...new Set(entries.map((entry) => entry.content_hash))]);
    return entries.flatMap((entry) => {
      const text = bodies.get(entry.content_hash)?.text;
      return text === undefined ? [] : [{ ...entry, text }];
    });
  }

  async listProjectDocuments(projectId: string, includeFirstText = true): Promise<ProjectDocumentRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[Array<ProjectDocumentRecord & { active_chunk_set_id?: string }>]>(
      `SELECT project_id, document_id, state, active_chunk_set_id,
        (SELECT VALUE exact_terms FROM ONLY type::record('document', $parent.document_id)) AS exact_terms,
        (SELECT VALUE role FROM ONLY type::record('document', $parent.document_id)) AS role,
        (SELECT VALUE title FROM ONLY type::record('document', $parent.document_id)) AS title,
        (SELECT VALUE canonical_url FROM ONLY type::record('document', $parent.document_id)) AS url,
        (SELECT VALUE scholar_id FROM ONLY type::record('document', $parent.document_id)) AS scholar_id
       FROM project_document WHERE project_id = $project_id ORDER BY document_id ASC`,
      { project_id: projectId },
    ).collect();
    const chunks = includeFirstText ? await this.listMembershipChunks(rows) : [];
    const firstText = new Map<string, string>();
    for (const chunk of chunks) {
      if (!firstText.has(chunk.document_id)) firstText.set(chunk.document_id, chunk.text);
    }
    return rows.map(({ active_chunk_set_id: _active, ...row }) => ({
      ...row, ...(includeFirstText ? { text: firstText.get(row.document_id) } : {}),
    }));
  }

  async getProjectDocumentRecord(
    projectId: string,
    documentId: string,
    bodyStart = 0,
    bodyBytes = 64 * 1024,
  ): Promise<DocumentRecordReadback | undefined> {
    const db = await this.open();
    const membership = await db.select<{
      project_id: string;
      document_id: string;
      state: 'lexical_active' | 'metadata_archive';
      active_chunk_set_id?: string;
      source_map_id?: string | null;
      extraction_provenance?: unknown;
      title?: string;
      url?: string;
    }>(new RecordId('project_document', `${projectId}_${documentId}`));
    if (!membership || membership.project_id !== projectId || membership.document_id !== documentId) {
      return undefined;
    }
    const document = await db.select<{
      title?: string;
      canonical_url?: string;
      scholar_id?: string;
      extraction_provenance?: unknown;
      source_map_id?: string;
    }>(new RecordId('document', documentId));
    if (!document) return undefined;
    const provenance = readExtractionProvenance(membership.extraction_provenance === undefined
      ? document.extraction_provenance : membership.extraction_provenance);
    const record: ProjectDocumentRecord = {
      project_id: projectId,
      document_id: documentId,
      state: membership.state,
      title: membership.title ?? document.title ?? documentId,
      url: membership.url ?? document.canonical_url ?? '',
      ...(document.scholar_id ? { scholar_id: document.scholar_id } : {}),
      ...(provenance ? { extraction_provenance: provenance } : {}),
    };
    if (membership.state !== 'lexical_active') return { document: true, record };
    const [chunks] = membership.active_chunk_set_id
      ? await db.query<[Array<{ chunk_index: number; text: string }>]>(
        `SELECT chunk_index, text FROM chunk
         WHERE document_id = $document_id AND chunk_set_id = $chunk_set_id
         ORDER BY chunk_index ASC`,
        { document_id: documentId, chunk_set_id: membership.active_chunk_set_id },
      ).collect()
      : await db.query<[Array<{ chunk_index: number; text: string }>]>(
        `SELECT chunk_index, text FROM chunk
         WHERE document_id = $document_id AND chunk_set_id = NONE
         ORDER BY chunk_index ASC`,
        { document_id: documentId },
      ).collect();
    if (!chunks.length) return { document: true, record };
    if (bodyBytes === 0) {
      const totalBytes = chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.text, 'utf8'), 0);
      const start = Math.max(0, Math.min(bodyStart, totalBytes));
      return {
        document: true,
        record,
        body_span: { start, end: start, total_bytes: totalBytes },
        omitted_fields: ['body'],
      };
    }
    const text = chunks.map((chunk) => chunk.text).join('');
    const page = utf8Page(text, bodyStart, bodyBytes);
    const mapId = membership.source_map_id === undefined ? document.source_map_id : membership.source_map_id;
    const refs = await this.documentPageRefs(mapId ?? undefined, text, page);
    return {
      document: true,
      record,
      body: page.body,
      body_span: page.span,
      ...(refs ? { source_refs: refs } : {}),
      ...(page.next !== undefined ? { next_body_offset: page.next } : {}),
    };
  }

  async listProjectDocumentChunks(projectId: string): Promise<ProjectDocumentChunkRecord[]> {
    const db = await this.open();
    const [memberships] = await db.query<[Array<{ document_id: string; active_chunk_set_id?: string }>]>(
      `SELECT document_id, active_chunk_set_id FROM project_document
       WHERE project_id = $project_id AND state = 'lexical_active' ORDER BY document_id ASC`,
      { project_id: projectId },
    ).collect();
    return await this.listMembershipChunks(memberships);
  }

  private async listMembershipChunks(
    memberships: Array<{ document_id: string; active_chunk_set_id?: string }>,
  ): Promise<ProjectDocumentChunkRecord[]> {
    const db = await this.open();
    const rows: ProjectDocumentChunkRecord[] = [];
    const active = new Map(memberships.map((row) => [row.document_id, row.active_chunk_set_id]));
    for (let offset = 0; offset < memberships.length; offset += 250) {
      const bindings: Record<string, string> = {};
      const predicates = memberships.slice(offset, offset + 250).map((row, index) => {
        bindings[`document_${index}`] = row.document_id;
        if (row.active_chunk_set_id) bindings[`set_${index}`] = row.active_chunk_set_id;
        return `(document_id = $document_${index} AND chunk_set_id = ${row.active_chunk_set_id ? `$set_${index}` : 'NONE'})`;
      });
      const [batch] = await db.query<[Array<ProjectDocumentChunkRecord & { chunk_set_id?: string }>]>(
        `SELECT document_id, chunk_index, chunk_set_id, title, url, text, content_hash FROM chunk
         WHERE ${predicates.join(' OR ')} ORDER BY document_id ASC, chunk_index ASC`,
        bindings,
      ).collect();
      for (const { chunk_set_id, ...chunk } of batch) {
        if (chunk_set_id === active.get(chunk.document_id)) rows.push(chunk);
      }
    }
    return rows;
  }

  async listProjectSessions(projectId: string): Promise<MemorySessionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[MemorySessionRecord[]]>(
      `SELECT * OMIT id FROM memory_session
       WHERE project_id = $project_id ORDER BY created_at ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async listProjectIntents(projectId: string): Promise<IntentRevisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[IntentRevisionRecord[]]>(
      `SELECT * OMIT id FROM intent_revision
       WHERE project_id = $project_id ORDER BY created_at ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async listAssertions(projectId: string): Promise<AssertionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[AssertionRecord[]]>(
      `SELECT * OMIT id FROM assertion
       WHERE project_id = $project_id AND status IN ['suggested', 'confirmed']
       ORDER BY recorded_at ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async findContextAssertions(projectId: string, labels: string[]): Promise<AssertionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[AssertionRecord[]]>(
      `SELECT * OMIT id FROM assertion WHERE project_id = $project_id
       AND status IN ['suggested', 'confirmed'] AND (string::lowercase(subject) IN $labels OR string::lowercase(predicate) IN $labels)
       ORDER BY recorded_at DESC LIMIT 6`, { project_id: projectId, labels },
    ).collect();
    return rows;
  }

  async aggregateAssertions(projectIds: string[], input: AssertionAggregateInput) {
    const db = await this.open();
    const observedAt = new Date().toISOString();
    const selectors = ASSERTION_CONTEXT_FIELDS.filter(field => input.context?.[field] !== undefined);
    const scope = `project_id IN $project_ids AND ($predicate = NONE OR predicate = $predicate)
      AND ($subject = NONE OR subject = $subject)
      ${input.subjects ? 'AND subject IN $subjects' : ''}
      ${selectors.map(field => `AND context.${field} = $context.${field}`).join(' ')}
      AND (valid_from = NONE OR valid_from <= $valid_at) AND (valid_to = NONE OR valid_to > $valid_at)`;
    const where = `${scope}
      AND (status = $status OR ($historical = true AND status = 'superseded' AND superseded_from_status = $status))
      AND recorded_at <= $recorded_as_of AND (recorded_until = NONE OR recorded_until > $recorded_as_of)`;
    const params = { project_ids: projectIds, predicate: input.predicate, subject: input.subject, subjects: input.subjects,
      context: input.context, status: input.status ?? 'confirmed',
      historical: Boolean(input.recorded_as_of), recorded_as_of: input.recorded_as_of ?? observedAt, valid_at: input.valid_at ?? observedAt };
    const data = await this.transaction(db, async tx => {
      if (input.recorded_as_of) {
        const [unknown] = await tx.query<[Array<{ count: number }>]>(`SELECT count() AS count FROM assertion WHERE ${scope}
          AND recorded_at <= $recorded_as_of AND (recorded_until = NONE OR recorded_until > $recorded_as_of)
          AND (status = 'forgotten' OR (status = 'superseded' AND superseded_from_status = NONE)) GROUP ALL`,params).collect();
        if (unknown[0]?.count) throw new Error('historical assertion status is unavailable for legacy or forgotten records; inspect their revisions instead of treating an incomplete population as complete');
      }
      const [counts] = await tx.query<[Array<{ matched:number }>]>(`SELECT count() AS matched FROM assertion WHERE ${where} GROUP ALL`,params).collect();
      const matched = counts[0]?.matched ?? 0;
      if (matched > 1 && !input.allow_mixed_contexts) {
        const [scopes] = await tx.query<[unknown[]]>(`SELECT ${AGGREGATE_CONTEXT_FIELDS} FROM assertion
          WHERE ${where} GROUP BY ${AGGREGATE_CONTEXT_FIELDS} LIMIT 2`, params).collect();
        if (scopes.length > 1) return summarizeAssertionAggregate(input, matched, [], 'mixed_contexts');
      }
      if (input.subjects) {
        const [cohort] = await tx.query<[Array<{ subject: string; matches: number }>]>(`SELECT subject, count() AS matches
          FROM assertion WHERE ${where} GROUP BY subject`, params).collect();
        const covered = new Map(cohort.map(row => [row.subject, row.matches]));
        const missing = input.subjects.filter(subject => !covered.has(subject));
        const duplicates = cohort.filter(row => row.matches > 1).map(row => row.subject);
        if (missing.length || duplicates.length) {
          return { ...summarizeAssertionAggregate(input, matched, [], 'incomplete_cohort'),
            cohort_gaps: { missing: missing.length, duplicates: duplicates.length,
              missing_examples: missing.slice(0, 5), duplicate_examples: duplicates.slice(0, 5) } };
        }
      }
      if (input.require_complete_candidates) {
        const [incomplete] = await tx.query<[Array<{ matched: number }>]>(`SELECT count() AS matched FROM assertion
          WHERE ${where} AND (context.candidate_scope.coverage = NONE OR context.candidate_scope.coverage != 'complete') GROUP ALL`, params).collect();
        if (!matched || incomplete[0]?.matched) return summarizeAssertionAggregate(input, matched, [], 'incomplete_candidates');
      }
      if (input.operation === 'count') return summarizeAssertionAggregate(input, matched, []);
      const [groups] = await tx.query<[NumericGroup[]]>(`SELECT unit, count() AS numeric_count, math::sum(value) AS sum, math::min(value) AS min, math::max(value) AS max
         FROM assertion WHERE ${where} AND type::is_number(value) GROUP BY unit LIMIT 101`,params).collect();
      return summarizeAssertionAggregate(input, matched, groups);
    });
    return { ...data, population: { scope: 'all_matching_assertions',
      complete: !['mixed_contexts', 'incomplete_cohort', 'incomplete_candidates'].includes(data.status), project_ids: projectIds,
      predicate: input.predicate ?? null, subject: input.subject ?? null, status: input.status ?? 'confirmed',
      ...(input.subjects ? { requested_subject_count: input.subjects.length } : {}),
      ...(input.context ? { context: input.context } : {}),
      recorded_as_of: params.recorded_as_of, valid_at: params.valid_at }, observed_at: observedAt, source: 'database_aggregate', top_k_used: false };
  }

  // No LIMIT here or in any query that adds conditions to an indexed one: engine 3.0.2 cuts the rows before it checks
  // the added conditions, unless the query also has ORDER BY.
  async findAssertion(input: {
    projectId: string;
    subject: string;
    predicate: string;
    object?: string;
    value?: string | number | boolean | null;
  }): Promise<AssertionRecord | undefined> {
    const db = await this.open();
    const [rows] = await db.query<[AssertionRecord[]]>(
      `SELECT * OMIT id FROM assertion
       WHERE project_id = $project_id AND subject = $subject AND predicate = $predicate
         AND object = $object AND value = $value
         AND status IN ['suggested', 'confirmed']`,
      {
        project_id: input.projectId,
        subject: input.subject,
        predicate: input.predicate,
        object: input.object,
        value: input.value,
      },
    ).collect();
    return rows[0];
  }

  private async hydrateRetrieval(
    references: RetrievalReference[],
    retrievalFamily: 'exact' | 'vector' | 'bm25',
    preparedMemberships?: Array<{ project_id: string; document_id: string; state: string; active_chunk_set_id?: string }>,
  ): Promise<LocalSearchHit[]> {
    if (!references.length) return [];
    const db = await this.open();
    const documentReferences = references.filter((row) => row.source_family === 'document');
    const documentIds = [...new Set(documentReferences.map((row) => row.source_id))];
    const projectIds = [...new Set(references.map((row) => row.project_id))];
    const membershipRecords = [...new Map(documentReferences.map(row => [
      `${row.project_id}\0${row.source_id}`, new RecordId('project_document', `${row.project_id}_${row.source_id}`),
    ])).values()];
    const [memberships] = preparedMemberships ? [preparedMemberships] : membershipRecords.length ? await db.query<[Array<{
      project_id: string; document_id: string; state: string; active_chunk_set_id?: string;
    }>]>(`SELECT project_id, document_id, state, active_chunk_set_id FROM $membership_records
       WHERE project_id IN $project_ids AND state = 'lexical_active'`,
      { membership_records: membershipRecords, project_ids: projectIds }).collect() : [[]];
    const active = new Map(memberships.filter(row => row.state === 'lexical_active')
      .map(row => [`${row.project_id}\0${row.document_id}`, row]));
    const chunkIndex = (row: RetrievalReference): number | undefined => {
      const prefix = `document:${row.source_id}:`, value = row.item_id.slice(prefix.length);
      return row.item_id.startsWith(prefix) && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))
        ? Number(value) : undefined;
    };
    const documentKey = (documentId: string, setId: string | undefined, index: number, hash: string): string =>
      `${documentId}\0${setId ?? ''}\0${index}\0${hash}`;
    const documentRequests = new Map<string, {
      document_id: string; hash: string; index: number; set?: string; legacy: boolean;
    }>();
    for (const row of documentReferences) {
      const membership = active.get(`${row.project_id}\0${row.source_id}`), selectedIndex = chunkIndex(row);
      if (!membership || selectedIndex === undefined) continue;
      documentRequests.set(documentKey(row.source_id, membership.active_chunk_set_id, selectedIndex, row.content_hash), {
        document_id: row.source_id, hash: row.content_hash, index: selectedIndex,
        set: membership.active_chunk_set_id, legacy: retrievalFamily === 'bm25' && !row.content_hash,
      });
    }
    const sourceIds = [...new Set(references
      .filter((row) => row.source_family === 'code').map((row) => row.source_id))];
    const sourceRecords = references.filter((row) => row.source_family === 'code')
      .map((row) => new RecordId('project_source_entry', `${row.project_id}_${row.source_id}`));
    type DocumentBody = { document_id: string; chunk_set_id?: string; chunk_index: number;
      text: string; content_hash: string; source_map?: DocumentSourceMap };
    const loadDocuments = async (keys: string[]): Promise<Map<string, DocumentBody>> => {
      if (!keys.length) return new Map();
      const bindings: Record<string, string | number> = {};
      const predicates = keys.map((key, index) => {
        const row = documentRequests.get(key)!;
        bindings[`document_${index}`] = row.document_id;
        bindings[`hash_${index}`] = row.hash;
        bindings[`index_${index}`] = row.index;
        if (row.set) bindings[`set_${index}`] = row.set;
        return `(document_id = $document_${index}${row.legacy ? '' : ` AND content_hash = $hash_${index}`}
          AND chunk_index = $index_${index} AND chunk_set_id = ${row.set ? `$set_${index}` : 'NONE'})`;
      });
      const [rows] = await db.query<[DocumentBody[]]>(
        `SELECT document_id, chunk_set_id, chunk_index, text, content_hash, source_map FROM chunk
         WHERE ${predicates.join(' OR ')}`, bindings,
      ).collect();
      return new Map(rows.map(row => [documentKey(row.document_id, row.chunk_set_id, row.chunk_index, row.content_hash ?? ''), row]));
    };
    const [cachedDocuments, legacyDocuments] = await Promise.all([
      this.retrievalReads.read('document-chunk', [...documentRequests].filter(([, row]) => !row.legacy).map(([key]) => key),
        loadDocuments, row => retrievalBodyBytes(row.text, row.source_map)),
      loadDocuments([...documentRequests].filter(([, row]) => row.legacy).map(([key]) => key)),
    ]);
    const documents = new Map([...cachedDocuments, ...legacyDocuments]);
    const [documentMetadata] = documentIds.length
      ? await db.query<[Array<{
        document_id: string;
        kind?: string;
        updated_at?: string;
        catalog_asset_id?: string;
        catalog_revision_id?: string;
        role?: ProjectDocumentRole;
      }>]>(
        `SELECT record::id(id) AS document_id, kind, updated_at, catalog_asset_id, catalog_revision_id, role
         FROM $document_records WHERE id != NONE`,
        { document_records: documentIds.map(id => new RecordId('document', id)) },
      ).collect()
      : [[]];
    const [sourceEntries] = sourceIds.length
      ? await db.query<[Array<{
        entry_id: string;
        project_id: string;
        root: string;
        path: string;
        content_hash: string;
        role?: ProjectDocumentRole;
        source_map_id?: string;
      }>]>(
        `SELECT entry_id, project_id, root, path, content_hash, role, source_map_id FROM $source_records
         WHERE project_id IN $project_ids AND entry_id IN $source_ids
           AND active = true AND searchable = true`,
        { project_ids: projectIds, source_ids: sourceIds, source_records: sourceRecords },
      ).collect()
      : [[]];
    const hashes = [...new Set(sourceEntries.map((row) => row.content_hash))];
    const sourceBodies = await this.readSourceBodies(hashes);
    const metadata = new Map(documentMetadata.map((row) => [row.document_id, row]));
    const entries = new Map(sourceEntries.map((row) => [`${row.project_id}\0${row.entry_id}`, row]));
    const bodies = new Map([...sourceBodies].map(([hash, row]) => [hash, row.text]));
    const maps = await this.documentSourceMaps(sourceEntries.map(row => row.source_map_id));
    return references.flatMap<LocalSearchHit>((reference) => {
      if (reference.source_family === 'document') {
        const membership = active.get(`${reference.project_id}\0${reference.source_id}`), index = chunkIndex(reference);
        if (!membership || index === undefined) return [];
        const row = documents.get(documentKey(reference.source_id, membership.active_chunk_set_id, index, reference.content_hash));
        if (!row) return [];
        const document = metadata.get(reference.source_id);
        const recordId = document?.catalog_asset_id ?? reference.source_id;
        return [{
          document_id: reference.source_id,
          record_id: recordId,
          body_handle: recordId,
          ...(document?.catalog_revision_id ? { revision_id: document.catalog_revision_id } : {}),
          index_freshness: 'current' as const,
          title: reference.title,
          url: reference.url,
          description: row.text.slice(0, 500),
          content: row.text,
          source_map: readDocumentSourceMap(row.source_map, row.text),
          score: reference.score,
          project_ids: [reference.project_id],
          source_family: 'document' as const,
          retrieval_family: retrievalFamily,
          kind: document?.kind,
          role: document?.role,
          recorded_at: document?.updated_at,
        }];
      }
      const entry = entries.get(`${reference.project_id}\0${reference.source_id}`);
      if (!entry || entry.content_hash !== reference.content_hash) return [];
      const text = bodies.get(entry.content_hash);
      if (!text) return [];
      const start = Math.max(0, Math.min(reference.span_start ?? 0, text.length));
      const end = Math.max(start, Math.min(reference.span_end ?? text.length, text.length));
      const matched = text.slice(start, end);
      return [{
        document_id: `source-${entry.content_hash.slice(0, 24)}`,
        record_id: entry.entry_id,
        body_handle: entry.entry_id,
        source_span: { start, end },
        index_freshness: 'current' as const,
        title: `${entry.root}/${entry.path}`,
        url: reference.url,
        description: matched.slice(0, 500),
        content: matched,
        source_map: sliceDocumentSourceMaps(maps.get(entry.source_map_id ?? ''), text, [{ start, end }])[0],
        score: reference.score,
        project_ids: [reference.project_id],
        source_family: 'code' as const,
        retrieval_family: retrievalFamily,
        kind: 'source',
        role: entry.role ?? reference.role as ProjectDocumentRole | undefined,
      }];
    }).filter((row, index, rows) => rows.findIndex((candidate) => (
      candidate.source_family === row.source_family
      && candidate.document_id === row.document_id
      && candidate.project_ids[0] === row.project_ids[0]
    )) === index);
  }

  async projectReadiness(projectId: string) {
    const db = await this.open();
    const [catalog, lexical, vectors, queue, latest] = await db.query<[
      Array<{ count: number }>, Array<{ count: number }>, Array<{ count: number }>,
      Array<{ kind: string; stage?: string; status: string; count: number }>, Array<{ updated_at: string; stage?: string }>,
    ]>(`SELECT count() AS count FROM catalog_asset WHERE project_id = $project_id GROUP ALL;
      SELECT count() AS count FROM project_document WHERE project_id = $project_id AND state = 'lexical_active' GROUP ALL;
      SELECT count() AS count FROM retrieval_vector WHERE project_id = $project_id GROUP ALL;
      SELECT kind, stage, status, count() AS count FROM knowledge_job WHERE project_id = $project_id
        AND status IN ['queued', 'running', 'failed'] GROUP BY kind, stage, status;
      SELECT updated_at, stage FROM knowledge_job WHERE project_id = $project_id ORDER BY updated_at DESC LIMIT 1;`,
    { project_id: projectId }).collect();
    return { project_id: projectId, durable_records: catalog[0]?.count ?? 0,
      lexical_documents: lexical[0]?.count ?? 0, vector_items: vectors[0]?.count ?? 0,
      vector_enabled: this.vectorBackend !== undefined, queue,
      last_progress_at: latest[0]?.updated_at, last_stage: latest[0]?.stage,
      note: 'Durable records, lexical documents and vector chunks have different units; counts are not coverage percentages.' };
  }

  async retrievalScope(projectId: string, filters: ResearchSearchFilters): Promise<RetrievalScope> {
    const db = await this.open();
    const [catalog, sources, documents] = await db.query<[
      Array<{ asset_id: string; kind: string; namespace?: string; sport?: string; folder?: string; model_id?: string }>,
      Array<{ entry_id: string; root: string; path: string; content_hash: string; role?: string }>,
      Array<{ document_id: string; title?: string; url?: string }>,
    ]>(`SELECT asset_id, kind, fields.namespace AS namespace, fields.sport AS sport,
        fields.folder AS folder, fields.model_id AS model_id FROM catalog_revision
        WHERE project_id = $project_id AND revision_id IN (SELECT VALUE current_revision_id FROM catalog_asset WHERE project_id = $project_id);
      SELECT entry_id, root, path, content_hash, role FROM project_source_entry
        WHERE project_id = $project_id AND active = true AND searchable = true;
      SELECT document_id, title, url FROM project_document WHERE project_id = $project_id AND state = 'lexical_active';`,
    { project_id: projectId }).collect();
    const catalogDocuments = new Map(catalog.map(row => [`catalog-${createHash('sha256').update(row.asset_id).digest('hex').slice(0, 32)}`, row]));
    const selectedSources = sources.filter(row => matchesScope(filters, `${row.root}/${row.path}`, row)
      && (!filters.roles?.length || filters.roles.includes(row.role as ProjectDocumentRole))
      && (!filters.kinds?.length || filters.kinds.includes('source')));
    return { document_ids: documents.filter(row => {
      const record = catalogDocuments.get(row.document_id);
      return matchesScope(filters, `${record?.asset_id ?? ''} ${row.title ?? ''} ${row.url ?? ''}`, record)
        && (!filters.kinds?.length || filters.kinds.includes(record?.kind ?? 'document'));
    }).map(row => row.document_id), source_ids: selectedSources.map(row => row.entry_id),
    content_hashes: [...new Set(selectedSources.map(row => row.content_hash))] };
  }

  async searchProjectExact(
    projectId: string,
    normalizedQuery: string,
    limit: number,
    scope?: RetrievalScope,
  ): Promise<LocalSearchHit[]> {
    const db = await this.open();
    const candidateLimit = Math.min(100, Math.max(limit * 4, limit));
    const [rows] = await db.query<[RetrievalReference[]]>(
      `SELECT item_id, project_id, source_family, source_id, title, url, content_hash,
         span_start, span_end, role,
         1 AS score FROM retrieval_exact
       WHERE project_id = $project_id AND normalized_term = $normalized_query
         AND ($unscoped OR (source_family = 'document' AND source_id IN $document_ids) OR (source_family = 'code' AND source_id IN $source_ids))
       ORDER BY title ASC LIMIT $limit`,
      { project_id: projectId, normalized_query: normalizedQuery, limit: candidateLimit,
        unscoped: !scope, document_ids: scope?.document_ids ?? [], source_ids: scope?.source_ids ?? [] },
    ).collect();
    const distinct = rows.filter((row, index) => rows.findIndex((candidate) => (
      candidate.project_id === row.project_id
      && candidate.source_family === row.source_family
      && candidate.source_id === row.source_id
    )) === index).slice(0, limit);
    return await this.hydrateRetrieval(distinct, 'exact');
  }

  // Undefined when the project has no document vector of this model, so the caller can report a model mismatch.
  private async searchDocumentVectors(
    projectId: string, embeddingModel: string, embedding: number[], limit: number, scope?: RetrievalScope,
  ): Promise<LocalSearchHit[] | undefined> {
    const db = await this.open();
    const generation = await db.select<{ generation?: string; published_at?: string }>(catalogRecordId('retrieval_generation', `${projectId}\0document`));
    const top = await this.searchIndexes.searchVectors(projectId, embeddingModel, `${generation?.generation ?? ''}\0${generation?.published_at ?? ''}`,
      embedding, limit, scope && new Set(scope.document_ids));
    if (!top) return undefined;
    const [rows] = await db.query<[Array<Omit<RetrievalReference, 'score'> & { id: RecordId }>]>(
      `SELECT id, item_id, project_id, source_family, source_id, title, url, content_hash, span_start, span_end, role
       FROM $ids WHERE id != NONE`, { ids: top.map(({ id }) => new RecordId('retrieval_vector', id)) },
    ).collect();
    const found = new Map(rows.map(({ id, ...row }) => [String(id.id), row]));
    return await this.hydrateRetrieval(top.flatMap(({ id, score }) => {
      const reference = found.get(id);
      return reference ? [{ ...reference, score }] : [];
    }), 'vector');
  }

  async searchProjectVector(
    projectId: string,
    embeddingModel: string,
    embedding: number[],
    limit: number,
    scope?: RetrievalScope,
  ): Promise<LocalSearchHit[]> {
    validateEmbeddingBatch([embedding], 1);
    const db = await this.open();
    const scopeClause = ` AND ($unscoped OR (source_family = 'document' AND source_id IN $document_ids) OR (source_family = 'code' AND source_id IN $source_ids))`;
    const scopeParams = { unscoped: !scope, document_ids: scope?.document_ids ?? [], source_ids: scope?.source_ids ?? [] };
    const assertFingerprint = async () => {
      const [models] = await db.query<[Array<{ embedding_model: string }>]>(
        'SELECT embedding_model FROM retrieval_vector WHERE project_id = $project_id GROUP BY embedding_model',
        { project_id: projectId },
      ).collect();
      if (models.length && !models.some(row => row.embedding_model === embeddingModel)) {
        throw new Error('embedding index fingerprint mismatch; rebuild derived indexes with the current provider; source records remain preserved');
      }
    };
    const cappedLimit = Math.min(Math.max(limit, 1), 100);
    // Code passages in the same list push records out of it; code is found by its words instead.
    if (this.documentVectorsOnly) {
      const found = await this.searchDocumentVectors(projectId, embeddingModel, embedding, cappedLimit, scope);
      if (!found) await assertFingerprint();
      return found ?? [];
    }
    if (this.vectorBackend !== 'exhaustive' && !scope) {
      const [scope] = await db.query<[Array<Omit<RetrievalReference, 'score'> & { embedding: number[] }>]>(
        `SELECT item_id, project_id, source_family, source_id, title, url, content_hash,
           span_start, span_end, role, embedding FROM retrieval_vector
         WHERE project_id = $project_id AND embedding_model = $embedding_model ${scopeClause} LIMIT $scope_limit`,
        { project_id: projectId, embedding_model: embeddingModel, scope_limit: 1_025, ...scopeParams },
      ).collect();
      if (scope.length <= 1_024) {
        if (!scope.length) await assertFingerprint();
        const references = scope.map(({ embedding: stored, ...row }) => ({
          ...row, score: cosineSimilarity(stored, embedding),
        })).sort((left, right) => stableVectorScore(right.score) - stableVectorScore(left.score)
          || left.item_id.localeCompare(right.item_id))
          .filter((row, index, rows) => rows.findIndex((candidate) => (
            candidate.source_family === row.source_family && candidate.source_id === row.source_id
          )) === index).slice(0, cappedLimit);
        return await this.hydrateRetrieval(references, 'vector');
      }
    }
    if (this.vectorBackend === 'exhaustive' || scope) {
      const ranked: Array<RetrievalReference & { embedding?: number[] }> = [];
      const pageSize = 500;
      const maxRows = 100_000;
      for (let offset = 0; offset < maxRows; offset += pageSize) {
        const [page] = await db.query<[Array<Omit<RetrievalReference, 'score'> & { embedding: number[] }>]>(
          `SELECT item_id, project_id, source_family, source_id, title, url, content_hash,
             span_start, span_end, role, embedding
           FROM retrieval_vector
           WHERE project_id = $project_id AND embedding_model = $embedding_model ${scopeClause}
           ORDER BY item_id ASC LIMIT $page_size START $offset`,
          { project_id: projectId, embedding_model: embeddingModel, page_size: pageSize, offset, ...scopeParams },
        ).collect();
        for (const row of page) ranked.push({ ...row, score: cosineSimilarity(row.embedding, embedding) });
        if (page.length < pageSize) break;
      }
      const references = ranked.sort((left, right) => (
        stableVectorScore(right.score) - stableVectorScore(left.score)
          || left.item_id.localeCompare(right.item_id)
      ))
        .filter((row, index, values) => values.findIndex((candidate) => (
          candidate.project_id === row.project_id
          && candidate.source_family === row.source_family
          && candidate.source_id === row.source_id
        )) === index)
        .slice(0, cappedLimit)
        .map(({ embedding: _embedding, ...row }) => row);
      if (!ranked.length) await assertFingerprint();
      return await this.hydrateRetrieval(references, 'vector');
    }
    type KnnRow = Omit<RetrievalReference, 'score'> & { distance: number };
    const queryKnn = async (queryLimit: number): Promise<KnnRow[]> => {
      const rawLimit = Math.min(100, Math.max(queryLimit * 4, queryLimit));
      const [rows] = await db.query<[KnnRow[]]>(
        `SELECT item_id, project_id, source_family, source_id, title, url, content_hash,
           span_start, span_end, role,
           vector::distance::knn() AS distance
         FROM retrieval_vector
         WHERE project_id = $project_id AND embedding_model = $embedding_model
           AND embedding <|${rawLimit}, ${HNSW_SEARCH_EF}|> $embedding
         ORDER BY distance ASC, item_id ASC LIMIT $limit`,
        { project_id: projectId, embedding_model: embeddingModel, embedding, limit: rawLimit },
      ).collect();
      return rows.sort((left, right) => (
        stableVectorScore(left.distance) - stableVectorScore(right.distance)
          || left.item_id.localeCompare(right.item_id)
      )).filter((row, index, values) => values.findIndex((candidate) => (
        candidate.project_id === row.project_id
        && candidate.source_family === row.source_family
        && candidate.source_id === row.source_id
      )) === index).slice(0, queryLimit);
    };
    // A project filter inside the kNN operator is slow. Search all projects wider and filter here: the nearest
    // distinct sources are the same whenever the wider search already holds enough of them.
    const queryWide = async (): Promise<KnnRow[] | undefined> => {
      for (const k of exp.legacyLanes() ? [] : WIDE_KNN) {
        const [near] = await db.query<[Array<KnnRow & { embedding_model: string }>]>(
          `SELECT item_id, project_id, source_family, source_id, title, url, content_hash,
             span_start, span_end, role, embedding_model,
             vector::distance::knn() AS distance
           FROM retrieval_vector
           WHERE embedding <|${k}, ${Math.max(HNSW_SEARCH_EF, k)}|> $embedding`,
          { embedding },
        ).collect();
        const seen = new Set<string>(), distinct: KnnRow[] = [];
        for (const { embedding_model: model, ...row } of near
          .filter((row) => row.project_id === projectId && row.embedding_model === embeddingModel)
          .sort((left, right) => stableVectorScore(left.distance) - stableVectorScore(right.distance)
            || left.item_id.localeCompare(right.item_id))) {
          const key = `${row.source_family}\0${row.source_id}`;
          if (!seen.has(key)) { seen.add(key); distinct.push(row); }
        }
        if (distinct.length >= cappedLimit) return distinct.slice(0, cappedLimit);
      }
      return undefined;
    };
    const wide = await queryWide();
    const pageLimit = Math.min(cappedLimit, 10);
    const pageRows = wide ?? await queryKnn(pageLimit);
    const expandedRows = !wide && cappedLimit > pageLimit ? await queryKnn(cappedLimit) : [];
    const rows = [...pageRows, ...expandedRows].filter((row, index, values) => values.findIndex((candidate) => (
      candidate.project_id === row.project_id
      && candidate.source_family === row.source_family
      && candidate.source_id === row.source_id
    )) === index).slice(0, cappedLimit);
    const references = rows.map((row) => ({
      ...row,
      score: 1 - Number(row.distance),
    }));
    return await this.hydrateRetrieval(references, 'vector');
  }

  async searchSourceRanks(query: string, limit: number, scope?: RetrievalScope): Promise<Array<{ content_hash: string; score: number }>> {
    const db = await this.open();
    const [rows] = await db.query<[Array<{ content_hash: string; score: number }>]>(
      `SELECT content_hash, search::score(0) AS score
       FROM source_body WHERE text ${exp.ftMatch()} $query AND ($unscoped OR content_hash IN $hashes)
       ORDER BY score DESC, content_hash ASC LIMIT $limit`,
      { query, limit: Math.min(Math.max(limit * 20, 100), 500), unscoped: !scope, hashes: scope?.content_hashes ?? [] },
    ).collect();
    return rows;
  }

  private async searchProjectSources(
    projectId: string,
    snapshotId: string | undefined,
    query: string,
    limit: number,
    preparedRanks?: () => ReturnType<ResearchStore['searchSourceRanks']>,
    scope?: RetrievalScope,
  ): Promise<LocalSearchHit[]> {
    if (!snapshotId) return [];
    const db = await this.open();
    const rows = await (preparedRanks ? preparedRanks() : this.searchSourceRanks(query, limit, scope));
    if (!rows.length) return [];
    const hashes = rows.map((row) => row.content_hash);
    type SourceEntry = {
      entry_id: string;
      root: string;
      path: string;
      content_hash: string;
      role?: ProjectDocumentRole;
      source_map_id?: string;
    };
    // One equality lookup per hash uses source_entry_hash; an IN list scans every entry of the project.
    const lookup = async (): Promise<[SourceEntry[]]> => {
      const [groups] = await db.query<[Array<Array<SourceEntry & { project_id: string; active?: boolean; searchable?: boolean }>>]>(
        `RETURN $hashes.map(|$hash| (SELECT entry_id, root, path, content_hash, role, source_map_id, project_id, active, searchable
           FROM project_source_entry WHERE content_hash = $hash))`,
        { hashes },
      ).collect();
      return [groups.flat()
        .filter((entry) => entry.project_id === projectId && entry.active === true && entry.searchable === true)
        .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))];
    };
    const [entries] = !scope && !exp.legacyLanes() ? await lookup() : await db.query<[SourceEntry[]]>(
      `SELECT entry_id, root, path, content_hash, role, source_map_id FROM project_source_entry
       WHERE project_id = $project_id
         AND active = true AND searchable = true AND content_hash IN $hashes
         AND ($unscoped OR entry_id IN $source_ids)
       ORDER BY path ASC`,
      { project_id: projectId, hashes, unscoped: !scope, source_ids: scope?.source_ids ?? [] },
    ).collect();
    const firstPath = new Map<string, {
      entry_id: string; root: string; path: string; role?: ProjectDocumentRole; source_map_id?: string;
    }>();
    for (const entry of entries) {
      if (!firstPath.has(entry.content_hash)) firstPath.set(entry.content_hash, entry);
    }
    const selected = rows.filter((row) => firstPath.has(row.content_hash)).slice(0, limit);
    const bodies = await this.readSourceBodies(selected.map(row => row.content_hash));
    const maps = await this.documentSourceMaps(selected.map(row => firstPath.get(row.content_hash)?.source_map_id));
    return selected.flatMap((row) => {
      const entry = firstPath.get(row.content_hash);
      const text = bodies.get(row.content_hash)?.text;
      if (!entry || text === undefined) return [];
      return [{
        document_id: `source-${row.content_hash.slice(0, 24)}`,
        record_id: entry.entry_id,
        body_handle: entry.entry_id,
        source_span: { start: 0, end: text.length },
        index_freshness: 'current' as const,
        title: `${entry.root}/${entry.path}`,
        url: `surf://projects/${projectId}/files/${entry.entry_id}`,
        description: text.slice(0, 500),
        content: text,
        source_map: readDocumentSourceMap(maps.get(entry.source_map_id ?? ''), text),
        score: Number(row.score),
        project_ids: [projectId],
        source_family: 'code' as const,
        retrieval_family: 'bm25' as const,
        kind: 'source',
        role: entry.role,
      }];
    }).slice(0, limit);
  }

  async searchProjectBm25(
    projectId: string, query: string, limit: number,
    preparedSourceRanks?: () => ReturnType<ResearchStore['searchSourceRanks']>,
    scope?: RetrievalScope,
  ): Promise<LocalSearchHit[]> {
    // As in the database, a text must hold all words of the query.
    if (this.wordsInMemory) return fuseByRank(await Promise.all([
      this.searchDocumentWords(projectId, [[query]], limit, scope), this.searchFunctionCards(projectId, [[query]], limit, scope)]), limit);
    const db = await this.open();
    const project = await this.getProject(projectId);
    const [memberships] = await db.query<[Array<{ document_id: string; active_chunk_set_id?: string }>]>(
      `SELECT document_id, active_chunk_set_id FROM project_document
       WHERE project_id = $project_id AND state = 'lexical_active' AND ($unscoped OR document_id IN $document_ids)`,
      { project_id: projectId, unscoped: !scope, document_ids: scope?.document_ids ?? [] },
    ).collect();
    type ChunkHit = { document_id: string; chunk_index: number; title: string; url: string; content_hash?: string; chunk_set_id?: string; score: number };
    const chunkLimit = Math.min(100, limit * 4);
    const byteOrder = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
    // Membership filtering in SurrealQL scans the id list per match; filtering the matches here returns the same rows far faster.
    const [rows] = !memberships.length ? [[] as ChunkHit[]] : exp.legacyLanes() ? await db.query<[ChunkHit[]]>(
      `SELECT document_id, chunk_index, title, url, content_hash, search::score(0) AS score
       FROM chunk
       WHERE text ${exp.ftMatch()} $query
         AND document_id IN $document_ids
         AND chunk_set_id = $active_memberships[document_id].active_chunk_set_id
       ORDER BY score DESC, document_id ASC, chunk_index ASC LIMIT $chunk_limit`,
      {
        query, chunk_limit: chunkLimit,
        document_ids: memberships.map((row) => row.document_id),
        active_memberships: Object.fromEntries(memberships.map((row) => [row.document_id, row])),
      },
    ).collect() : await (async () => {
      const active = new Map(memberships.map((row) => [row.document_id, row.active_chunk_set_id]));
      const [matches] = await db.query<[ChunkHit[]]>(
        `SELECT document_id, chunk_index, title, url, content_hash, chunk_set_id, search::score(0) AS score
         FROM chunk WHERE text ${exp.ftMatch()} $query`,
        { query },
      ).collect();
      return [matches.filter((row) => active.has(row.document_id) && active.get(row.document_id) === row.chunk_set_id)
        .sort((left, right) => Number(right.score) - Number(left.score)
          || byteOrder(left.document_id, right.document_id) || left.chunk_index - right.chunk_index)
        .slice(0, chunkLimit)] as [ChunkHit[]];
    })();
    const documentReferences = rows.filter((row, index) => (
      rows.findIndex((candidate) => candidate.document_id === row.document_id) === index
    )).map((row) => ({
      item_id: `document:${row.document_id}:${row.chunk_index}`, project_id: projectId,
      source_id: row.document_id, content_hash: row.content_hash ?? '',
      title: row.title, url: row.url, score: Number(row.score),
      source_family: 'document' as const,
    }));
    const documents = await this.hydrateRetrieval(documentReferences, 'bm25', memberships.map(row => ({
      ...row, project_id: projectId, state: 'lexical_active',
    })));
    const sources = await this.searchProjectSources(
      projectId,
      project?.active_source_snapshot_id,
      query,
      limit,
      preparedSourceRanks,
      scope,
    );
    return fuseByRank([documents, sources], limit);
  }

  private readonly pathIndexes = new Map<string, PathIndex>();

  private async pathIndex(projectId: string, snapshotId: string): Promise<PathIndex> {
    const key = `${projectId}\0${snapshotId}`, known = this.pathIndexes.get(key);
    if (known) return known;
    const db = await this.open();
    const [entries] = await db.query<[Array<{ content_hash: string; path: string; active?: boolean; searchable?: boolean }>]>(
      'SELECT content_hash, path, active, searchable FROM project_source_entry WHERE project_id = $project_id', { project_id: projectId },
    ).collect();
    const usable = entries.filter(entry => entry.active === true && entry.searchable === true);
    const index = new PathIndex(usable.length, usable);
    for (const old of this.pathIndexes.keys()) if (old.startsWith(`${projectId}\0`)) this.pathIndexes.delete(old);
    this.pathIndexes.set(key, index);
    while (this.pathIndexes.size > 8) this.pathIndexes.delete(this.pathIndexes.keys().next().value!);
    return index;
  }

  private async rescoreByPassage(
    ranks: Array<{ content_hash: string; score: number }>, words: string[][], frequency: number[], top: number,
  ): Promise<Array<{ content_hash: string; score: number }>> {
    const head = ranks.slice(0, top);
    if (!head.length) return ranks;
    const bodies = await this.readSourceBodies(head.map(row => row.content_hash));
    const size = Math.max(50_000, ...frequency);
    const weights = frequency.map(count => Math.log(1 + (size - count + 0.5) / (count + 0.5)));
    const passages = head.map(row => bestPassage(bodies.get(row.content_hash)?.text ?? '', words, weights));
    const topScore = head[0].score || 1, topPassage = Math.max(...passages) || 1;
    return [...head.map((row, index) => ({ ...row, score: 0.3 * row.score / topScore + 0.7 * passages[index] / topPassage }))
      .sort((left, right) => right.score - left.score || (left.content_hash < right.content_hash ? -1 : 1)), ...ranks.slice(top).map(row => ({ ...row, score: 0 }))];
  }

  // Partial keyword matching: separate ranked lists for documents, code files and graph records of one project.
  async searchProjectAnyWords(projectId: string, words: string[][], limit: number, scope?: RetrievalScope): Promise<{
    documents: LocalSearchHit[]; sources: LocalSearchHit[];
  }> {
    if (!words.length) return { documents: [], sources: [] };
    const db = await this.open();
    const spellings = [...new Set(words.flat())];
    const lookup = async <T>(sql: string, params: Record<string, unknown> = {}): Promise<Map<string, T[]>> => new Map(await mapLimited(spellings, 4,
      async word => [word, (await db.query<[T[]]>(sql, { ...params, word }).collect())[0]] as const));
    const [memberships] = await db.query<[Array<{ document_id: string; active_chunk_set_id?: string }>]>(
      "SELECT document_id, active_chunk_set_id FROM project_document WHERE project_id = $project_id AND state = 'lexical_active'",
      { project_id: projectId },
    ).collect();
    const allowed = scope ? new Set(scope.document_ids) : undefined;
    const active = new Map(memberships.filter(row => !allowed || allowed.has(row.document_id)).map(row => [row.document_id, row.active_chunk_set_id]));
    const snapshotId = (await this.getProject(projectId))?.active_source_snapshot_id;
    type ChunkRow = { id: RecordId; document_id: string; chunk_index: number; chunk_set_id?: string; score: number };
    type SourceRow = [content_hash: string, score: number];
    const [chunkRows, sourceRows, paths] = await Promise.all([
      active.size ? lookup<ChunkRow>('SELECT id, document_id, chunk_index, chunk_set_id, search::score(0) AS score FROM chunk WHERE text @0@ $word') : new Map<string, ChunkRow[]>(),
      snapshotId ? lookup<SourceRow>('SELECT VALUE [record::id(id), search::score(0)] FROM source_body WHERE text @0@ $word') : new Map<string, SourceRow[]>(),
      snapshotId ? this.pathIndex(projectId, snapshotId) : undefined,
    ]);
    const chunks = sumWordScores(words, chunkRows, row => active.has(row.document_id) && active.get(row.document_id) === row.chunk_set_id
      ? `${row.document_id}\0${row.chunk_index}` : undefined, row => Number(row.score));
    const best = new Map<string, { id: RecordId; score: number }>();
    for (const [, { row, score }] of chunks) {
      if (!best.has(row.document_id)) best.set(row.document_id, { id: row.id, score });
      if (best.size >= limit) break;
    }
    const [bodies] = best.size ? await db.query<[Array<{ document_id: string; chunk_index: number; title: string; url: string; content_hash?: string }>]>(
      'SELECT document_id, chunk_index, title, url, content_hash FROM $ids WHERE id != NONE', { ids: [...best.values()].map(row => row.id) },
    ).collect() : [[]];
    const documents = await this.hydrateRetrieval(bodies.map(row => ({
      item_id: `document:${row.document_id}:${row.chunk_index}`, project_id: projectId, source_id: row.document_id,
      content_hash: row.content_hash ?? '', title: row.title, url: row.url, score: best.get(row.document_id)!.score, source_family: 'document' as const,
    })).sort((left, right) => right.score - left.score || (left.source_id < right.source_id ? -1 : 1)), 'bm25');
    const totals = new Map(sumWordScores(words, sourceRows, row => row[0], row => Number(row[1])).map(([hash, entry]) => [hash, entry.score]));
    const pathRows = new Map(spellings.map(word => [word, paths?.lookup(word) ?? []]));
    for (const [hash, entry] of sumWordScores(words, pathRows, row => row.content_hash, row => row.score)) totals.set(hash, (totals.get(hash) ?? 0) + entry.score);
    const inScope = scope && new Set(scope.content_hashes);
    let ranks = [...totals].filter(([hash]) => paths?.has(hash) && (!inScope || inScope.has(hash))).map(([content_hash, score]) => ({ content_hash, score }))
      .sort((left, right) => right.score - left.score || (left.content_hash < right.content_hash ? -1 : 1)).slice(0, 500);
    if (exp.passages(this.compacted) && ranks.length) ranks = await this.rescoreByPassage(ranks, words,
      words.map(forms => Math.max(...forms.map(form => sourceRows.get(form)?.length ?? 0))), 50);
    const sources = await this.searchProjectSources(projectId, snapshotId, '', limit, async () => ranks, scope);
    return { documents, sources };
  }

  async searchProject(projectId: string, query: string, limit: number): Promise<LocalSearchHit[]> {
    return await this.searchProjectBm25(projectId, query, limit);
  }

  async counts(projectId: string): Promise<{
    searchEvents: number;
    documents: number;
    citationObservations: number;
    sourceEntries: number;
    sessions: number;
    plans: number;
    experiments: number;
    decisions: number;
  }> {
    const db = await this.open();
    const [events, documents, citations, sources, sessions, plans, experiments, decisions] = await db.query<[
      Array<{ count: number }>, Array<{ count: number }>, Array<{ count: number }>,
      Array<{ count: number }>, Array<{ count: number }>, Array<{ count: number }>,
      Array<{ count: number }>, Array<{ count: number }>,
    ]>(
      `SELECT count() AS count FROM search_event WHERE project_id = $project_id GROUP ALL;
       SELECT count() AS count FROM project_document WHERE project_id = $project_id GROUP ALL;
       SELECT count() AS count FROM metadata_observation
       WHERE project_id = $project_id AND kind = 'citation_count' GROUP ALL;
       SELECT count() AS count FROM project_source_entry
       WHERE project_id = $project_id AND active = true GROUP ALL;
       SELECT count() AS count FROM memory_session WHERE project_id = $project_id GROUP ALL;
       SELECT count() AS count FROM plan_revision WHERE project_id = $project_id GROUP ALL;
       SELECT count() AS count FROM experiment_run WHERE project_id = $project_id GROUP ALL;
       SELECT count() AS count FROM decision WHERE project_id = $project_id GROUP ALL;`,
      { project_id: projectId },
    ).collect();
    return {
      searchEvents: Number(events[0]?.count ?? 0),
      documents: Number(documents[0]?.count ?? 0),
      citationObservations: Number(citations[0]?.count ?? 0),
      sourceEntries: Number(sources[0]?.count ?? 0),
      sessions: Number(sessions[0]?.count ?? 0),
      plans: Number(plans[0]?.count ?? 0),
      experiments: Number(experiments[0]?.count ?? 0),
      decisions: Number(decisions[0]?.count ?? 0),
    };
  }
}
