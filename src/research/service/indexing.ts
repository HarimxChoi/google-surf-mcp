import { createHash } from 'node:crypto';
import { functionCards } from '../functionCards.js';
import { basename, extname } from 'node:path';
import type {
  CodeSymbolRecord, CatalogRecordReadback, KnowledgeJobRecord, KnowledgeJobSummary, RetrievalIndexItem
} from '../contracts.js';
import { runCodeStructureBatchStream, type CodeSourceInput } from '../codeStructure.js';
import type { RecordId } from 'surrealdb';
import { cosineSimilarity, embeddingIndexKey, validateEmbeddingBatch } from '../dense.js';
import { embeddingBatchSize } from '../resources.js';
import { DOCUMENT_CHUNK_CHARS, documentChunks } from '../documentChunks.js';
import { compactSourceVectorItems, prunedVectorIds, retrievalGenerationDigest } from '../retrievalBuild.js';
import { normalizeEntityName } from '../entities.js';
import { type CodeSourceManifestEntry } from '../store.js';
import { GRAPH_ALGORITHM_VERSION, RETRIEVAL_ALGORITHM_VERSION, knowledgeJobKey, stableJson } from './common.js';
import { ServiceGraphs } from './graphs.js';

const CODE_ALGORITHM_VERSION = 'tree-sitter-v8-query-global-linking';

function exactTerms(...values: Array<string | undefined>): string[] {
  return [...new Set(values.flatMap((value) => {
    if (!value) return [];
    const identifiers = (value.match(/[\p{L}\p{N}][\p{L}\p{N}_.:/-]*/gu) ?? [])
      .filter(token => /[_:/.-]|\d/.test(token));
    return [value, ...identifiers].map(normalizeEntityName).filter(Boolean);
  }))];
}

function semanticSourceChunks(text: string): Array<{ text: string; start: number; end: number }> {
  const chunks: Array<{ text: string; start: number; end: number }> = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + DOCUMENT_CHUNK_CHARS, text.length);
    if (end < text.length) {
      const boundary = text.lastIndexOf('\n', end);
      if (boundary > start + DOCUMENT_CHUNK_CHARS / 2) end = boundary + 1;
    }
    chunks.push({ text: text.slice(start, end), start, end });
    start = end;
  }
  return chunks;
}

// Builds what search reads: text pieces, vectors, code structure and function texts.
export abstract class ServiceIndexing extends ServiceGraphs {
  protected scheduleCodePrune(projectId: string, codeSnapshotId: string): void {
    this.schedule(async () => {
      // A newer snapshot schedules its own run.
      if ((await this.store.getProject(projectId))?.active_code_snapshot_id !== codeSnapshotId) return;
      await this.store.pruneCodeStructure(projectId, codeSnapshotId, () => this.drainRequested);
    });
  }

  protected async functionTextsReady(projectId: string): Promise<boolean> {
    const project = await this.ensureProject(projectId);
    return !(project.active_code_snapshot_id || project.active_source_snapshot_id) || !!project.function_cards_snapshot_id;
  }

  protected usesFunctionTexts(): boolean { return this.fast; }

  protected scheduleFunctionCards(projectId: string): void {
    this.schedule(async () => await this.locked(`code:${projectId}`, async () => {
      const snapshotId = (await this.store.getProject(projectId))?.active_code_snapshot_id;
      if (snapshotId) await this.writeFunctionCards(projectId, snapshotId, await this.store.listCodeSymbols(projectId));
    }));
  }

  protected async indexCatalogRecord(record: CatalogRecordReadback): Promise<void> {
    const documentIdValue = `catalog-${createHash('sha256')
      .update(record.asset.asset_id).digest('hex').slice(0, 32)}`;
    const titleValue = record.revision.fields.title ?? record.revision.fields.name;
    const title = typeof titleValue === 'string' && titleValue.trim()
      ? titleValue.slice(0, 1_000)
      : `${record.asset.kind}: ${record.asset.asset_id}`.slice(0, 1_000);
    const fallbackText = stableJson(record.revision.fields);
    const chunkSetId = record.revision.body_blob_id
      ?? createHash('sha256').update(fallbackText).digest('hex');
    const indexed = await this.store.indexedCatalogVersion(record.asset.project_id, documentIdValue);
    if (indexed?.chunk_set_id === chunkSetId && indexed.revision_id === record.revision.revision_id) return;
    const now = new Date().toISOString();
    let chunkIndex = 0;
    let bodyOffset = 0;
    let hasBodyPage = false;
    for (;;) {
      const page = record.revision.body_blob_id
        ? await this.store.getCatalogRecord(
          record.asset.project_id,
          record.asset.asset_id,
          record.revision.revision,
          bodyOffset,
          1024 * 1024,
        )
        : undefined;
      const text = page?.body ?? (!hasBodyPage ? fallbackText : '');
      if (text) {
        const pageStart = page?.body_span?.start ?? 0;
        const chunks = documentChunks(text).map((chunk) => {
          const currentIndex = chunkIndex++;
          return {
            chunk_id: `${documentIdValue}_${chunkSetId.slice(0, 16)}_${currentIndex}`,
            document_id: documentIdValue,
            chunk_set_id: chunkSetId,
            chunk_index: currentIndex,
            title,
            url: `surf://projects/${record.asset.project_id}/records/${encodeURIComponent(record.asset.asset_id)}`,
            text: chunk.text,
            content_hash: chunk.content_hash,
            source_span: {
              start: pageStart + chunk.byte_start,
              end: pageStart + chunk.byte_end,
            },
            updated_at: now,
          };
        });
        await this.store.stageDocumentChunks(chunks);
      }
      hasBodyPage = true;
      if (!page?.next_body_offset) break;
      bodyOffset = page.next_body_offset;
    }
    if (!chunkIndex) return;
    await this.store.publishDocumentChunkSet({
      document_id: documentIdValue,
      canonical_url: `surf://projects/${record.asset.project_id}/records/${encodeURIComponent(record.asset.asset_id)}`,
      title,
      kind: record.asset.kind,
      content_hash: chunkSetId,
      catalog_asset_id: record.asset.asset_id,
      catalog_revision_id: record.revision.revision_id,
      exact_terms: exactTerms(record.asset.asset_id, ...['model_id', 'metric', 'evaluator_contract', 'namespace']
        .flatMap(key => typeof record.revision.fields[key] === 'string' ? [String(record.revision.fields[key])] : [])),
      role: record.revision.fields.document_role ?? (record.asset.kind === 'method' ? 'method'
        : record.asset.kind === 'measurement' ? 'result' : undefined),
      updated_at: now,
    }, {
      project_id: record.asset.project_id,
      document_id: documentIdValue,
      state: 'lexical_active',
      added_at: record.asset.created_at,
      updated_at: now,
    }, chunkSetId);
  }

  // Vectors stored before labels carried the encoder fingerprint are skipped by search. They move to the
  // current label after a sample, encoded again from the same text, matches what is stored.
  async relabelStaleVectors(quickCheck = false): Promise<Record<string, unknown>> {
    const model = embeddingIndexKey(this.embeddings), old = this.embeddings.modelId();
    if (!model || !old || model === old) return { relabeled: 0, reason: 'vector search is off' };
    const db = await this.store.open();
    // Asked per project, because that uses the index; the usual answer is that there is none.
    const projects = quickCheck ? (await this.store.listProjects()).map(project => project.project_id) : [];
    const found = projects.length ? await db.query<Array<RecordId[]>>(projects.map((_, n) => (
      `SELECT VALUE id FROM retrieval_vector WHERE project_id = $p${n} AND embedding_model = $old LIMIT 1`)).join(';'),
    { old, ...Object.fromEntries(projects.map((id, n) => [`p${n}`, id])) }).collect() : [];
    if (quickCheck && !found.some(rows => rows.length)) return { relabeled: 0 };
    const [groups] = await db.query<[Array<{ project_id: string; source_family: 'document' | 'code'; n: number }>]>(
      'SELECT project_id, source_family, count() AS n FROM retrieval_vector WHERE embedding_model = $old GROUP BY project_id, source_family', { old },
    ).collect();
    if (!groups.length) return { relabeled: 0 };
    const similarity: number[] = [];
    for (const { project_id, source_family } of groups.sort((a, b) => a.n - b.n)) {
      if (similarity.length >= 48) break;
      const indexed = await this.store.listRetrievalItemStates(project_id, source_family);
      if (!indexed.length) continue;
      const items = new Map((await this.buildRetrievalItems(project_id, source_family)).map(item => [item.item_id, item]));
      const states = indexed.filter(state => {
        const item = items.get(state.item_id);
        return item && state.text_hash === createHash('sha256').update(item.text).digest('hex');
      });
      const stride = Math.max(1, Math.floor(states.length / 12));
      const wanted = states.filter((_, index) => index % stride === 0).slice(0, 12).map(state => state.item_id);
      const [stored] = await db.query<[Array<{ item_id: string; embedding: number[] }>]>(
        'SELECT item_id, embedding FROM retrieval_vector WHERE project_id = $project_id AND embedding_model = $old AND item_id IN $wanted',
        { project_id, old, wanted },
      ).collect();
      if (!stored.length) continue;
      const fresh = await this.embeddings.embedPassages(stored.map(row => items.get(row.item_id)!.text));
      stored.forEach((row, index) => similarity.push(cosineSimilarity(row.embedding, fresh[index])));
    }
    similarity.sort((a, b) => a - b);
    const lowest = similarity[0] ?? 0, median = similarity[similarity.length >> 1] ?? 0;
    const check = { checked: similarity.length, lowest_similarity: similarity.length ? lowest : null };
    // Measured on 114 vectors of a real store: median 0.998, a few texts down to 0.971, and at most 0.948 for another text.
    if (median < 0.99 || lowest < 0.95) return { relabeled: 0, ...check, reason: 'the stored vectors could not be confirmed; run a rebuild instead' };
    let relabeled = 0;
    for (const table of ['retrieval_vector', 'retrieval_item']) {
      const [ids] = await db.query<[RecordId[]]>(`SELECT VALUE id FROM ${table} WHERE embedding_model = $old`, { old }).collect();
      for (let index = 0; index < ids.length; index += 500) {
        if (this.drainRequested) return { relabeled: index, ...check, reason: 'stopped; the next start continues' };
        await db.query('UPDATE $ids SET embedding_model = $model RETURN NONE', { ids: ids.slice(index, index + 500), model }).collect();
      }
      if (table === 'retrieval_vector') relabeled = ids.length;
    }
    return { relabeled, ...check };
  }

  private async buildRetrievalItems(
    projectId: string,
    sourceFamily: 'document' | 'code',
  ): Promise<RetrievalIndexItem[]> {
    const read = async <T>(lane: string, pending: Promise<T>): Promise<T> => {
      try { return await pending; } catch (error) {
        throw new Error(`retrieval ${lane}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    };
    const [documents, documentChunks, sources, symbols] = await Promise.all([
      sourceFamily === 'document' ? read('document metadata', this.store.listProjectDocuments(projectId, false)) : [],
      sourceFamily === 'document' ? read('document chunks', this.store.listProjectDocumentChunks(projectId)) : [],
      sourceFamily === 'code' ? this.store.listProjectSourceBodies(projectId) : [],
      sourceFamily === 'code' ? this.store.listCodeSymbols(projectId) : [],
    ]);
    const symbolNames = new Map<string, string[]>();
    for (const symbol of symbols) {
      const values = symbolNames.get(symbol.source_entry_id) ?? [];
      values.push(symbol.name);
      symbolNames.set(symbol.source_entry_id, values);
    }
    const documentsById = new Map(documents.map((document) => [document.document_id, document]));
    const documentItems: RetrievalIndexItem[] = documentChunks.flatMap((chunk) => {
      const document = documentsById.get(chunk.document_id);
      if (!document || document.state !== 'lexical_active') return [];
      return [{
        item_id: `document:${document.document_id}:${chunk.chunk_index}`,
        project_id: projectId,
        source_family: 'document',
        source_id: document.document_id,
        title: document.title,
        url: document.url,
        content_hash: chunk.content_hash,
        exact_terms: exactTerms(document.title, document.url, document.scholar_id, ...(document.exact_terms ?? [])),
        role: document.role,
        text: chunk.text,
      }];
    });
    const sourceItems: RetrievalIndexItem[] = sources.flatMap((source) => {
      const name = basename(source.path);
      const extension = extname(name);
      const terms = exactTerms(
        `${source.root}/${source.path}`,
        source.path,
        name,
        extension ? name.slice(0, -extension.length) : name,
        ...(source.aliases ?? []),
        ...(symbolNames.get(source.entry_id) ?? []),
      );
      return semanticSourceChunks(source.text).map((chunk, index) => ({
        item_id: `source:${source.entry_id}:${index}`,
        project_id: projectId,
        source_family: 'code',
        source_id: source.entry_id,
        title: `${source.root}/${source.path}`,
        url: `surf://projects/${projectId}/files/${source.entry_id}`,
        content_hash: source.content_hash,
        exact_terms: index === 0 ? terms : [],
        text: chunk.text,
        span_start: chunk.start,
        span_end: chunk.end,
        ...(source.role ? { role: source.role } : {}),
      }));
    });
    return [...documentItems, ...sourceItems];
  }

  protected async materializeRetrievalIndex(
    projectId: string,
    sourceFamily: 'document' | 'code',
  ): Promise<KnowledgeJobRecord | undefined> {
    // Per family: record indexing runs in the middle of a code run of the same project.
    return await this.locked(`retrieval:${projectId}\0${sourceFamily}`, async () => (
      await this.materializeRetrievalIndexLocked(projectId, sourceFamily)
    ));
  }

  private async materializeRetrievalIndexLocked(
    projectId: string,
    sourceFamily: 'document' | 'code',
  ): Promise<KnowledgeJobRecord | undefined> {
    const items = await this.buildRetrievalItems(projectId, sourceFamily);
    const digest = retrievalGenerationDigest(items);
    const delta = await this.store.planRetrievalItemDelta(projectId, sourceFamily, items).catch((error) => {
      throw new Error(`retrieval item-state planning: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    });
    const model = embeddingIndexKey(this.embeddings);
    if (!model || (sourceFamily === 'code' && this.store.documentVectorsOnly)) {
      // Code vectors from before the switch would still be found by searches that read all vectors.
      const stale = model ? await this.store.listVectorItemIds(projectId, 'code') : [];
      await this.store.commitRetrievalGeneration(projectId, sourceFamily, digest, delta, [], undefined, stale);
      return undefined;
    }
    const vectorItems = this.options.vectorBackend === 'compact'
      ? compactSourceVectorItems(items)
      : items;
    const prunedVectorItemIds = this.options.vectorBackend === 'compact'
      ? prunedVectorIds(await this.store.listVectorItemIds(projectId, sourceFamily), vectorItems)
      : [];
    const vectorsPruned = prunedVectorItemIds.length;
    const identity = {
      project_id: projectId,
      kind: 'retrieval_index' as const,
      source_hash: digest,
      schema_version: `retrieval-v2-${sourceFamily}-${this.embeddings.dimensions()}`,
      algorithm_version: `${RETRIEVAL_ALGORITHM_VERSION}:${sourceFamily}:${model}:${this.options.vectorBackend ?? 'hnsw'}`,
    };
    let job = await this.queueKnowledgeJob({
      ...identity,
      affected_source_ids: [...delta.changed_items, ...delta.removed_items].map((item) => item.source_id),
    });
    if (job.status === 'done') {
      if (!delta.inserted && !delta.updated && !delta.removed && !prunedVectorItemIds.length) return job;
      // The texts went back to a state that was indexed before, so the finished job runs again.
      job = await this.transitionKnowledgeJob({ project_id: projectId, job_id: job.job_id, status: 'queued' });
    }
    if (job.status === 'running') {
      job = await this.transitionKnowledgeJob({
        project_id: projectId,
        job_id: job.job_id,
        status: 'failed',
        error: 'interrupted before completion',
      });
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      job = await this.transitionKnowledgeJob({
        project_id: projectId,
        job_id: job.job_id,
        status: 'queued',
      });
    }
    if (job.status === 'queued') {
      job = await this.transitionKnowledgeJob({
        project_id: projectId,
        job_id: job.job_id,
        status: 'running',
      });
    }
    try {
      await this.updateKnowledgeJobProgress(projectId, job.job_id, 'embedding', 0, vectorItems.length);
      const states = new Map((await this.store.listRetrievalItemStates(projectId, sourceFamily))
        .map((state) => [state.item_id, state]));
      const pendingItems = vectorItems.filter((item) => {
        const state = states.get(item.item_id);
        return state?.embedding_model !== model || !state.embedding_hash;
      });
      const cacheKeys = pendingItems.map((item) => createHash('sha256')
        .update(stableJson({
          model,
          dimensions: this.embeddings.dimensions(),
          normalization: 'passage-v1',
          role: item.role ?? 'passage',
          text_hash: createHash('sha256').update(item.text).digest('hex'),
        })).digest('hex'));
      const cached = await this.store.cachedEmbeddings(cacheKeys);
      // Vectors written before index entries existed are still right for an unchanged text.
      const kept = sourceFamily === 'document' ? await this.store.storedVectors(projectId, model, pendingItems.filter((item) => !states.has(item.item_id))) : new Map<string, number[]>();
      pendingItems.forEach((item, index) => { const vector = kept.get(item.item_id); if (vector) cached.set(cacheKeys[index], vector); });
      const firstUse = new Map(cacheKeys.map((key, index) => [key, index] as const).reverse());
      const missing = pendingItems.map((item, index) => ({ item, index, cache_key: cacheKeys[index] }))
        .filter((row) => !cached.has(row.cache_key) && firstUse.get(row.cache_key) === row.index);
      const generatedByKey = new Map<string, number[]>();
      const batchSize = embeddingBatchSize(this.options.vectorBatchSize);
      for (let offset = 0; offset < missing.length; offset += batchSize) {
        if (await this.checkpointKnowledgeJobForDrain(
          projectId, job.job_id, 'embedding', offset, missing.length,
        )) return await this.store.getKnowledgeJob(job.job_id);
        if (await this.knowledgeJobCancelled(job.job_id)) throw new Error(`job ${job.job_id} cancelled`);
        const batch = missing.slice(offset, offset + batchSize);
        const generated = await this.embeddings.embedPassages(batch.map((row) => row.item.text));
        validateEmbeddingBatch(generated, batch.length);
        await this.store.putCachedEmbeddings(batch.map((row, index) => ({
          cache_key: row.cache_key,
          embedding: generated[index],
        })));
        batch.forEach((row, index) => generatedByKey.set(row.cache_key, generated[index]));
        await this.updateKnowledgeJobProgress(
          projectId, job.job_id, 'embedding', offset + batch.length, missing.length,
        );
        if (sourceFamily === 'code') await this.runUrgentJobs();
      }
      if (await this.knowledgeJobCancelled(job.job_id)) throw new Error(`job ${job.job_id} cancelled`);
      if (await this.checkpointKnowledgeJobForDrain(
        projectId, job.job_id, 'embedding', missing.length, missing.length,
      )) return await this.store.getKnowledgeJob(job.job_id);
      const vectors = cacheKeys.map((key) => cached.get(key) ?? generatedByKey.get(key)!);
      const currentItems = await this.buildRetrievalItems(projectId, sourceFamily);
      const currentDigest = createHash('sha256').update(JSON.stringify(currentItems.map((item) => ({
        item_id: item.item_id,
        content_hash: item.content_hash,
        exact_terms: item.exact_terms,
        text_hash: createHash('sha256').update(item.text).digest('hex'),
      })))).digest('hex');
      if (currentDigest !== digest) throw new Error('retrieval source superseded');
      await this.updateKnowledgeJobProgress(
        projectId, job.job_id, 'retrieval_publish', vectorItems.length, vectorItems.length,
      );
      const committed = await this.store.commitRetrievalGeneration(
        projectId,
        sourceFamily,
        digest,
        delta,
        pendingItems.map((item, index) => ({ item, embedding: vectors[index] })),
        model,
        prunedVectorItemIds,
        async (done, total) => {
          await this.updateKnowledgeJobProgress(projectId, job.job_id, 'retrieval_publish', done, total);
          return await this.checkpointKnowledgeJobForDrain(projectId, job.job_id, 'retrieval_publish', done, total);
        },
      );
      if (!committed) return await this.store.getKnowledgeJob(job.job_id);
      job = await this.transitionKnowledgeJob({
        project_id: projectId,
        job_id: job.job_id,
        status: 'done',
        result_digest: digest,
        result_counts: {
          retrieval_documents: sourceFamily === 'document' ? items.length : 0,
          retrieval_sources: sourceFamily === 'code' ? items.length : 0,
          retrieval_vectors: pendingItems.length,
          retrieval_vectors_pruned: vectorsPruned,
          retrieval_vectors_reused: vectors.length - missing.length,
          retrieval_items_inserted: delta.inserted,
          retrieval_items_updated: delta.updated,
          retrieval_items_removed: delta.removed,
          retrieval_items_unchanged: delta.unchanged,
        },
      });
      return job;
    } catch (error) {
      const current = await this.store.getKnowledgeJob(job.job_id);
      if (current?.status === 'running') {
        await this.transitionKnowledgeJob({
          project_id: projectId,
          job_id: job.job_id,
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }

  private async *codeSourceBatches(
    projectId: string,
    entries: CodeSourceManifestEntry[],
    loaded: { count: number },
  ): AsyncGenerator<CodeSourceInput[]> {
    let batch: CodeSourceManifestEntry[] = [];
    let bytes = 0;
    for (const entry of entries) {
      if (batch.length && bytes + entry.size > 8 * 1024 * 1024) {
        const sources = await this.store.loadCodeSourceBodies(batch);
        loaded.count += sources.length;
        yield sources.map((source) => ({ project_id: projectId, ...source }));
        batch = [];
        bytes = 0;
      }
      batch.push(entry);
      bytes += entry.size;
    }
    if (batch.length) {
      const sources = await this.store.loadCodeSourceBodies(batch);
      loaded.count += sources.length;
      yield sources.map((source) => ({ project_id: projectId, ...source }));
    }
  }

  async writeFunctionCards(projectId: string, codeSnapshotId: string, symbols: CodeSymbolRecord[]): Promise<number> {
    let count = 0;
    // Settings, results and notes have no functions but are searched the same way.
    const entries = [...await this.store.listCodeSourceEntries(projectId), ...await this.store.listCodeSourceEntries(projectId, false)];
    for await (const files of this.codeSourceBatches(projectId, entries, { count: 0 })) {
      const cards = functionCards(files, symbols);
      await this.store.replaceFunctionCards(projectId, codeSnapshotId, cards);
      count += cards.length;
    }
    await this.store.completeFunctionCards(projectId, codeSnapshotId);
    // Build and save the index now rather than during somebody's first search.
    if (this.fast) await this.store.searchFunctionCards(projectId, [['index']], 1);
    return count;
  }

  protected async materializeCodeStructure(
    projectId: string,
    snapshotId: string,
  ): Promise<KnowledgeJobRecord> {
    return await this.locked(`code:${projectId}`, async () => {
      const project = await this.store.getProject(projectId);
      if (project?.active_source_snapshot_id !== snapshotId) throw new Error('source snapshot superseded');
      const entries = await this.store.listCodeSourceEntries(projectId);
      let job = await this.locked('db-write', async () => {
        let current = await this.queueKnowledgeJob({
          project_id: projectId,
          kind: 'schema_link',
          source_hash: snapshotId,
          schema_version: 'code-v1',
          algorithm_version: CODE_ALGORITHM_VERSION,
          affected_source_ids: entries.map((entry) => entry.entry_id),
        });
        if (current.status === 'running') {
          current = await this.transitionKnowledgeJob({
            project_id: projectId,
            job_id: current.job_id,
            status: 'failed',
            error: 'interrupted before completion',
          });
        }
        if (current.status === 'failed' || current.status === 'cancelled') {
          current = await this.transitionKnowledgeJob({
            project_id: projectId,
            job_id: current.job_id,
            status: 'queued',
          });
        }
        if (current.status === 'queued') {
          current = await this.transitionKnowledgeJob({
            project_id: projectId,
            job_id: current.job_id,
            status: 'running',
          });
        }
        return current;
      });
      if (job.status === 'done') return job;
      try {
        await this.updateKnowledgeJobProgress(projectId, job.job_id, 'code_parse', 0, entries.length);
        const loaded = { count: 0 };
        const structure = await runCodeStructureBatchStream(
          this.codeSourceBatches(projectId, entries, loaded),
        );
        if (await this.knowledgeJobCancelled(job.job_id)) throw new Error(`job ${job.job_id} cancelled`);
        const deferred = entries.length - loaded.count;
        await this.updateKnowledgeJobProgress(projectId, job.job_id, 'code_publish', loaded.count, entries.length);
        job = await this.locked('db-write', async () => {
          const current = await this.store.getProject(projectId);
          if (current?.active_source_snapshot_id !== snapshotId) {
            throw new Error('source snapshot superseded');
          }
          const codeSnapshotId = `${snapshotId}-${createHash('sha256')
            .update(CODE_ALGORITHM_VERSION).digest('hex').slice(0, 12)}`;
          await this.store.replaceCodeStructure(
            projectId,
            codeSnapshotId,
            structure.symbols,
            structure.relations,
          );
          if (this.usesFunctionTexts()) await this.writeFunctionCards(projectId, codeSnapshotId, structure.symbols);
          await this.invalidateGraph(projectId, false);
          const completed = await this.transitionKnowledgeJob({
            project_id: projectId,
            job_id: job.job_id,
            status: 'done',
            result_digest: createHash('sha256')
              .update(`${structure.symbols.length}\0${structure.relations.length}\0${deferred}`)
              .digest('hex'),
            result_counts: {
              code_sources: loaded.count,
              code_sources_deferred: deferred,
              code_symbols: structure.symbols.length,
              code_relations: structure.relations.length,
            },
          });
          this.scheduleCodePrune(projectId, codeSnapshotId);
          return completed;
        });
        return job;
      } catch (error) {
        await this.locked('db-write', async () => {
          const current = await this.store.getKnowledgeJob(job.job_id);
          if (current?.status === 'running') {
            await this.transitionKnowledgeJob({
              project_id: projectId,
              job_id: job.job_id,
              status: 'failed',
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
        throw error;
      }
    });
  }

  async rebuildDerivedState(projectIdValue: string): Promise<{
    project_id: string;
    source_snapshot_id: string;
    code_job: KnowledgeJobSummary;
    retrieval_jobs?: KnowledgeJobSummary[];
    graph_job: KnowledgeJobSummary;
    projection_id: string;
    code_sources: number;
    code_sources_deferred: number;
    code_elapsed_ms: number;
    retrieval_elapsed_ms?: number;
    graph_elapsed_ms: number;
    graph_export_ms: number;
    graph_analysis_ms: number;
    graph_publish_ms: number;
    elapsed_ms: number;
  }> {
    const started = Date.now();
    const project = await this.ensureProject(projectIdValue);
    if (!project.active_source_snapshot_id) throw new Error('project has no source snapshot');
    const codeIdentity = {
      project_id: project.project_id,
      kind: 'schema_link' as const,
      source_hash: project.active_source_snapshot_id,
      schema_version: 'code-v1',
      algorithm_version: CODE_ALGORITHM_VERSION,
    };
    const [existingCodeJob, currentGraph, latestGraphJob] = await Promise.all([
      this.store.getKnowledgeJobByKey(knowledgeJobKey(codeIdentity)),
      this.store.currentGraph(project.project_id),
      this.store.latestKnowledgeJob(project.project_id, 'graph_projection'),
    ]);
    const currentGraphArtifact = currentGraph.current && currentGraph.projection_id
      ? await this.store.validateGraphArtifact(currentGraph.projection_id)
      : false;
    if (!this.embeddings.enabled()
      && existingCodeJob?.status === 'done' && existingCodeJob.result_counts
      && currentGraph.current && currentGraph.projection_id
      && currentGraphArtifact
      && latestGraphJob?.status === 'done'
      && latestGraphJob.algorithm_version === GRAPH_ALGORITHM_VERSION
      && latestGraphJob.result_digest === currentGraph.projection_id) {
      return {
        project_id: project.project_id,
        source_snapshot_id: project.active_source_snapshot_id,
        code_job: {
          job_id: existingCodeJob.job_id,
          status: existingCodeJob.status,
          attempts: existingCodeJob.attempts,
        },
        graph_job: {
          job_id: latestGraphJob.job_id,
          status: latestGraphJob.status,
          attempts: latestGraphJob.attempts,
        },
        projection_id: currentGraph.projection_id,
        code_sources: existingCodeJob.result_counts.code_sources ?? 0,
        code_sources_deferred: existingCodeJob.result_counts.code_sources_deferred ?? 0,
        code_elapsed_ms: 0,
        graph_elapsed_ms: 0,
        graph_export_ms: 0,
        graph_analysis_ms: 0,
        graph_publish_ms: 0,
        elapsed_ms: Date.now() - started,
      };
    }
    let codeJob = existingCodeJob;
    let codeSources = existingCodeJob?.result_counts?.code_sources ?? 0;
    let codeSourcesDeferred = existingCodeJob?.result_counts?.code_sources_deferred ?? 0;
    let codeElapsedMs = 0;
    if (codeJob?.status !== 'done' || !codeJob.result_counts) {
      const codeStarted = Date.now();
      codeJob = await this.materializeCodeStructure(
        project.project_id,
        project.active_source_snapshot_id,
      );
      codeSources = codeJob.result_counts?.code_sources ?? 0;
      codeSourcesDeferred = codeJob.result_counts?.code_sources_deferred ?? 0;
      codeElapsedMs = Date.now() - codeStarted;
    }
    if (!codeJob) throw new Error('code structure job unavailable');
    const retrievalStarted = Date.now();
    const retrievalJobs = (await Promise.all([
      this.materializeRetrievalIndex(project.project_id, 'document'),
      this.materializeRetrievalIndex(project.project_id, 'code'),
    ])).flatMap((job) => job ? [{
      job_id: job.job_id,
      status: job.status,
      attempts: job.attempts,
    }] : []);
    const retrievalElapsedMs = Date.now() - retrievalStarted;
    const graphStarted = Date.now();
    const graph = await this.materializeGraph([project.project_id]);
    this.scheduleSearchFiles(project.project_id);
    const graphElapsedMs = Date.now() - graphStarted;
    return {
      project_id: project.project_id,
      source_snapshot_id: project.active_source_snapshot_id,
      code_job: {
        job_id: codeJob.job_id,
        status: codeJob.status,
        attempts: codeJob.attempts,
      },
      ...(retrievalJobs.length ? { retrieval_jobs: retrievalJobs } : {}),
      graph_job: {
        job_id: graph.job.job_id,
        status: graph.job.status,
        attempts: graph.job.attempts,
      },
      projection_id: graph.projection.projection_id,
      code_sources: codeSources,
      code_sources_deferred: codeSourcesDeferred,
      code_elapsed_ms: codeElapsedMs,
      ...(retrievalJobs.length ? { retrieval_elapsed_ms: retrievalElapsedMs } : {}),
      graph_elapsed_ms: graphElapsedMs,
      graph_export_ms: graph.timings.export_ms,
      graph_analysis_ms: graph.timings.analysis_ms,
      graph_publish_ms: graph.timings.publish_ms,
      elapsed_ms: Date.now() - started,
    };
  }
}
