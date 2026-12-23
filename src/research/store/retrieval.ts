import { createHash } from 'node:crypto';
import { RecordId, Table } from 'surrealdb';
import type {
  RetrievalIndexItem
} from '../contracts.js';
import { validateEmbeddingBatch } from '../dense.js';
import { type RetrievalItemState, type RetrievalDeltaResult, type RetrievalDeltaPlan, UPSERT_ROWS, catalogRecordId, stableJson } from './common.js';
import { GraphStore } from './graphs.js';

function vectorId(projectId: string, itemId: string): RecordId {
  return new RecordId('retrieval_vector', createHash('sha256').update(`${projectId}\0${itemId}`).digest('hex'));
}

interface UpsertRow { id: RecordId; data: Record<string, unknown> }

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

// What search reads: text pieces, exact names and vectors, published one generation at a time.
export abstract class RetrievalStore extends GraphStore {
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
}
