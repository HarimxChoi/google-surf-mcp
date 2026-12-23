import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { RecordId, type Surreal, type SurrealTransaction } from 'surrealdb';
import { isRetryableTransactionError } from '../errors.js';
import type { OntologyTermRecord } from '../contracts.js';
import { DEFAULT_RESEARCH_QUERY_TIMEOUT_MS } from '../limits.js';
import { applyEmbeddedStorageDefaults } from '../resources.js';
import { RetrievalReadCache, retrievalBodyBytes } from '../retrievalReadCache.js';
import { isCompacted } from '../compactMarker.js';
import { closeAfterRequests } from '../engineClose.js';
import { type ArchivedJobSources } from '../jobSourceArchive.js';
import { SearchIndexes } from '../searchIndexes.js';
import { SCHEMA, HNSW_SCHEMA, TEXT_INDEXES, CORE_ONTOLOGY } from './schema.js';
import { rocksDbEndpoint } from './common.js';

// Opens and closes the database, and runs its transactions.
export abstract class StoreBase {
  private db?: Surreal;
  private opening?: Promise<Surreal>;
  protected readonly retrievalReads = new RetrievalReadCache();
  readonly searchIndexes: SearchIndexes;
  documentVectorsOnly = false;
  // Words are searched in memory, so the database holds no text or vector index of its own.
  wordsInMemory = false;
  protected jobArchive?: { name: string; sources: Promise<ArchivedJobSources> };
  // True once a compact run has finished on this store; decides the search and row format.
  compacted = false;

  constructor(
    protected readonly root: string,
    protected readonly endpoint = rocksDbEndpoint(resolve(root, 'surreal', 'rocksdb')),
    protected readonly queryTimeoutMs = DEFAULT_RESEARCH_QUERY_TIMEOUT_MS,
    protected readonly vectorBackend: 'hnsw' | 'exhaustive' | 'compact' = 'hnsw',
    protected readonly databaseNamespace = 'google_surf',
    protected readonly databaseName = 'research',
    protected readonly openTimeoutMs = 15_000,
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

  protected async readSourceBodies(hashes: string[]): Promise<Map<string, { content_hash: string; text: string }>> {
    return await this.retrievalReads.read('source-body', hashes, async missing => {
      const rows = await this.fetchSourceBodies(missing);
      return new Map(rows.map(row => [row.content_hash, row]));
    }, row => retrievalBodyBytes(row.text));
  }

  // By record id and in pages: a list condition on content_hash compares every body with every hash,
  // and one query for a whole project passes the query time limit.
  protected async fetchSourceBodies(hashes: string[]): Promise<Array<{ content_hash: string; text: string }>> {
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
      await db.query(HNSW_SCHEMA.replace(/;$/, build)).collect();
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

  protected async transaction<T>(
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
}
