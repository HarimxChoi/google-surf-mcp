import { createHash } from 'node:crypto';
import { RecordId } from 'surrealdb';
import type {
  LocalSearchHit, ProjectDocumentRole, ResearchSearchFilters
} from '../contracts.js';
import { matchesScope } from '../searchFilters.js';
import { cosineSimilarity, validateEmbeddingBatch } from '../dense.js';
import { retrievalBodyBytes } from '../retrievalReadCache.js';
import { bestPassage, mapLimited, PathIndex, sumWordScores } from '../anyWords.js';
import {
  readDocumentSourceMap, sliceDocumentSourceMaps,
  type DocumentSourceMap
} from '../../documentSourceMap.js';
import { type RetrievalScope, catalogRecordId } from './common.js';
import { RetrievalStore } from './retrieval.js';

const HNSW_SEARCH_EF = 400;
const WIDE_KNN = [400, 1_600];

const VECTOR_SCORE_SCALE = 100_000;

function fuseByRank(lists: LocalSearchHit[][], limit: number): LocalSearchHit[] {
  return lists.flatMap((rows) => rows.map((row, index) => ({ row, score: 1 / (60 + index + 1) })))
    .sort((a, b) => b.score - a.score || a.row.title.localeCompare(b.row.title)).slice(0, limit).map(({ row }) => row);
}

function stableVectorScore(value: number): number {
  return Math.round(value * VECTOR_SCORE_SCALE);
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

// Searches by exact name, words and vectors.
export abstract class SearchStore extends RetrievalStore {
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
      for (const k of WIDE_KNN) {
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
       FROM source_body WHERE text @0@ $query AND ($unscoped OR content_hash IN $hashes)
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
    preparedRanks?: () => ReturnType<SearchStore['searchSourceRanks']>,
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
    const [entries] = !scope ? await lookup() : await db.query<[SourceEntry[]]>(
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
    preparedSourceRanks?: () => ReturnType<SearchStore['searchSourceRanks']>,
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
    const [rows] = !memberships.length ? [[] as ChunkHit[]] : await (async () => {
      const active = new Map(memberships.map((row) => [row.document_id, row.active_chunk_set_id]));
      const [matches] = await db.query<[ChunkHit[]]>(
        `SELECT document_id, chunk_index, title, url, content_hash, chunk_set_id, search::score(0) AS score
         FROM chunk WHERE text @0@ $query`,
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
    if (this.compacted && ranks.length) ranks = await this.rescoreByPassage(ranks, words,
      words.map(forms => Math.max(...forms.map(form => sourceRows.get(form)?.length ?? 0))), 50);
    const sources = await this.searchProjectSources(projectId, snapshotId, '', limit, async () => ranks, scope);
    return { documents, sources };
  }
}
