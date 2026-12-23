import { createHash, randomUUID } from 'node:crypto';
import type { LocalSearchFamilies, LocalSearchHit, ProjectRecord, ResearchSearchFilters } from '../contracts.js';
import { embeddingIndexKey, validateEmbeddingBatch } from '../dense.js';
import { normalizeEntityName } from '../entities.js';
import { queryResponseDeadlineMs, ResearchQueryInterrupted, waitForQuery } from '../queryControl.js';
import { type ResearchQueryState, type ResearchSearchBatchResult, type RetrievalLane } from './types.js';
import { cleanText, ensureNotAborted, mapConcurrent } from './common.js';
import { filterSearchHits, tuneLocalQueries, retrievalLanes, isResearchQueryTimeout, HANGUL } from './queries.js';
import { fuseRankedGroups, fuseWeighted, exactTitleFirst, preserveBoundedCandidates } from './ranking.js';
import { ServiceRerank } from './rerank.js';

// SEARCH
export abstract class ServiceSearch extends ServiceRerank {
  queryStatus(requestId: string): ResearchQueryState {
    const state = this.queryStates.get(cleanText(requestId, 'request_id', 200));
    if (!state) throw new Error('query request_id not found; provide the caller-supplied request_id');
    return { ...state, project_ids: [...state.project_ids], completed_lanes: [...state.completed_lanes], degraded_lanes: [...state.degraded_lanes] };
  }

  cancelQuery(requestId: string, reason?: string): ResearchQueryState {
    const id = cleanText(requestId, 'request_id', 200);
    const state = this.queryStates.get(id);
    if (!state) throw new Error('query request_id not found; provide the caller-supplied request_id');
    if (state.status !== 'running' && state.status !== 'cancel_requested') return this.queryStatus(id);
    const updated: ResearchQueryState = {
      ...state,
      status: 'cancel_requested',
      updated_at: new Date().toISOString(),
      cancel_reason: reason?.trim().slice(0, 500) || 'caller_requested',
    };
    this.queryStates.set(id, updated);
    this.queryControllers.get(id)?.abort();
    return this.queryStatus(id);
  }

  private setQueryState(state: ResearchQueryState): void {
    this.queryStates.set(state.request_id, state);
    if (this.queryStates.size <= 100) return;
    for (const [requestId, candidate] of this.queryStates) {
      if (candidate.status === 'running' || candidate.status === 'cancel_requested') continue;
      this.queryStates.delete(requestId);
      if (this.queryStates.size <= 100) break;
    }
  }

  // Stored knowledge for a live web search: the ranking of project_memory_search, split by how each item was found.
  // `searchFamilies` would build the combined graph of all projects first.
  async searchStored(
    projectIdValue: string,
    query: string,
    queryVariants: string[],
    limit: number,
    includeProjectIds: string[] = [],
    signal?: AbortSignal,
  ): Promise<LocalSearchFamilies> {
    if (!this.fast && !queryVariants.length) return await this.searchFamilies(projectIdValue, query, limit, includeProjectIds, undefined, true, signal);
    const { results, degraded_lanes } = await this.searchBatch(projectIdValue, query, queryVariants, limit, includeProjectIds, signal);
    const found = (lane: RetrievalLane) => results.filter(row => (row.retrieval_families ?? [row.retrieval_family ?? 'bm25']).includes(lane));
    return { ranked: results, exact: found('exact'), bm25: found('bm25'), vector: found('vector'), graph: found('graph'), degraded_lanes };
  }

  async search(
    projectIdValue: string,
    query: string,
    limit: number,
    includeProjectIds: string[] = [],
    signal?: AbortSignal,
    filters?: ResearchSearchFilters,
  ): Promise<LocalSearchHit[]> {
    return (await this.searchBatch(
      projectIdValue,
      query,
      [],
      limit,
      includeProjectIds,
      signal,
      filters,
    )).results;
  }

  async searchBatch(
    projectIdValue: string,
    query: string,
    queryVariants: string[],
    limit: number,
    includeProjectIds: string[] = [],
    signal?: AbortSignal,
    filters?: ResearchSearchFilters,
    rerank = true,
    includePreRerank = false,
    requestIdValue?: string,
    responseDeadlineMs?: number,
  ): Promise<ResearchSearchBatchResult> {
    return await this.store.withRetrievalReadContext(() => this.searchBatchInContext(
      projectIdValue, query, queryVariants, limit, includeProjectIds, signal, filters,
      rerank, includePreRerank, requestIdValue, responseDeadlineMs,
    ));
  }

  private async searchBatchInContext(
    projectIdValue: string,
    query: string,
    queryVariants: string[],
    limit: number,
    includeProjectIds: string[] = [],
    signal?: AbortSignal,
    filters?: ResearchSearchFilters,
    rerank = true,
    includePreRerank = false,
    requestIdValue?: string,
    responseDeadlineMs?: number,
  ): Promise<ResearchSearchBatchResult> {
    const started = performance.now();
    const requestId = requestIdValue ? cleanText(requestIdValue, 'request_id', 200) : randomUUID();
    const degradedLanes = new Set<RetrievalLane>();
    const cappedLimit = Math.min(Math.max(limit, 1), 20);
    const candidateLimit = Math.min(40, cappedLimit * 3);
    const queries = tuneLocalQueries(query, queryVariants);
    const candidateCounts = { exact: 0, bm25: 0, vector: 0, graph: 0, fused: 0 };
    const slim = this.fast && !filters?.retrieval_lanes && !filters?.assertion_context;
    // Files are found once their function texts are written, some time after they were indexed or after an update of this package.
    // Until then the answer says that code is missing.
    if (this.fast && (await Promise.all([...new Set([projectIdValue, ...includeProjectIds])].map(id => this.functionTextsReady(id)))).includes(false)) degradedLanes.add('bm25');
    const lanes: Set<RetrievalLane> = slim ? new Set(['exact', 'vector']) : retrievalLanes(filters);
    const baseLanes = [...lanes].filter((lane) => lane !== 'graph'
      && (lane !== 'vector' || this.embeddings.enabled()));
    const laneRows = queries.map(() => new Map<RetrievalLane, LocalSearchHit[]>());
    const finishedLanes = queries.map(() => new Set<RetrievalLane>());
    let partialResults: LocalSearchHit[] = [];
    let graphProjectCount = 0;
    let embeddingFinishedAt = started;
    let embeddingPending = false;
    let retrievalFinishedAt = started;
    let retrievalComplete = false;
    let reranker: 'rrf_only' | 'local_vector' = 'rrf_only';
    const queryTimings = (stopped: number) => {
      const retrievalEnd = retrievalComplete ? retrievalFinishedAt : stopped;
      const embeddingEnd = Math.min(embeddingPending ? retrievalEnd : embeddingFinishedAt, retrievalEnd);
      // Non-overlapping wall-clock partitions; retrieval can run during embedding.
      return {
        embedding_ms: embeddingEnd - started,
        retrieval_ms: retrievalEnd - embeddingEnd,
        rerank_ms: stopped - retrievalEnd,
      };
    };
    const existingState = this.queryStates.get(requestId);
    if (existingState?.status === 'running' || existingState?.status === 'cancel_requested') {
      throw new Error(`query request_id already active: ${requestId}`);
    }
    const controller = new AbortController();
    const cancelFromCaller = () => {
      const state = this.queryStates.get(requestId);
      if (state?.status === 'running') this.setQueryState({
        ...state, status: 'cancel_requested', cancel_reason: 'caller_cancelled', updated_at: new Date().toISOString(),
      });
      controller.abort();
    };
    signal?.addEventListener('abort', cancelFromCaller, { once: true });
    if (signal?.aborted) controller.abort();
    const deadlineMs = queryResponseDeadlineMs(responseDeadlineMs);
    const deadlineTimer = deadlineMs === undefined ? undefined : setTimeout(() => {
      const state = this.queryStates.get(requestId);
      if (state?.status === 'running') {
        this.setQueryState({
          ...state,
          status: 'cancel_requested',
          updated_at: new Date().toISOString(),
          cancel_reason: 'response_deadline',
        });
      }
      controller.abort();
    }, deadlineMs);
    deadlineTimer?.unref();
    const projectIds = [...new Set([projectIdValue, ...includeProjectIds])];
    const startedAt = new Date().toISOString();
    this.queryControllers.set(requestId, controller);
    this.setQueryState({
      request_id: requestId,
      project_ids: projectIds,
      query_hash: createHash('sha256').update(query).digest('hex'),
      status: 'running',
      phase: 'retrieval',
      completed_lanes: [],
      degraded_lanes: [],
      started_at: startedAt,
      updated_at: startedAt,
      ...(deadlineMs !== undefined ? { deadline_ms: deadlineMs } : {}),
    });
    const publishLane = (index: number, lane: RetrievalLane, rows: LocalSearchHit[], complete: boolean, degraded: boolean) => {
      if (controller.signal.aborted || this.queryStates.get(requestId)?.status !== 'running') return;
      laneRows[index].set(lane, rows);
      if (complete) finishedLanes[index].add(lane);
      if (degraded) degradedLanes.add(lane);
      for (const family of baseLanes) {
        candidateCounts[family] = laneRows.reduce((sum, group) => sum + (group.get(family)?.length ?? 0), 0);
      }
      const groups = laneRows.flatMap((group) => baseLanes.map((family) => group.get(family) ?? []));
      const expanded = fuseRankedGroups(groups, candidateLimit);
      partialResults = preserveBoundedCandidates(
        fuseRankedGroups(groups.map((rows) => rows.slice(0, cappedLimit)), cappedLimit), expanded, candidateLimit,
      ).slice(0, cappedLimit);
      candidateCounts.fused = expanded.length;
      this.setQueryState({
        ...this.queryStates.get(requestId)!,
        completed_lanes: baseLanes.filter((family) => !degradedLanes.has(family)
          && finishedLanes.every((group) => group.has(family))),
        degraded_lanes: [...degradedLanes].sort(), updated_at: new Date().toISOString(),
      });
    };
    try {
    ensureNotAborted(controller.signal);
    let vectors: Array<number[] | undefined> = queries.map(() => undefined);
    embeddingPending = lanes.has('vector') && this.embeddings.enabled();
    const vectorWork = embeddingPending
      ? this.searchRead(['query-embeddings', queries], async () => {
        embeddingIndexKey(this.embeddings);
        const generated = this.embeddings.embedQueries ? await this.embeddings.embedQueries(queries)
          : await Promise.all(queries.map((value) => this.embeddings.embedQuery(value)));
        validateEmbeddingBatch(generated, queries.length);
        return generated;
      }, controller.signal)
        .then((generated) => { if (!controller.signal.aborted) vectors = generated; return generated; })
        .catch(() => vectors)
        .finally(() => {
          if (!controller.signal.aborted) {
            embeddingFinishedAt = performance.now();
            embeddingPending = false;
          }
        })
      : Promise.resolve(vectors);
    const queryGroups = await mapConcurrent(queries, 2, async (value, index) => {
      ensureNotAborted(controller.signal);
      const families = await waitForQuery(this.searchFamilies(
        projectIdValue,
        value,
        candidateLimit,
        includeProjectIds,
        vectorWork.then((generated) => generated[index]),
        false,
        controller.signal,
        slim ? { ...filters, retrieval_lanes: ['exact', 'vector'] } : filters,
        (lane, rows, complete, degraded) => publishLane(index, lane, rows, complete, degraded),
      ), controller.signal);
      for (const lane of baseLanes) publishLane(index, lane, families[lane], true, families.degraded_lanes.includes(lane));
      const groups = [families.exact, families.bm25, families.vector, families.graph];
      return {
        bounded: groups.map((rows) => rows.slice(0, cappedLimit)),
        expanded: groups,
      };
    });
    const boundedBaseFused = fuseRankedGroups(
      queryGroups.flatMap((group) => group.bounded),
      cappedLimit,
    );
    const baseFused = fuseRankedGroups(
      queryGroups.flatMap((group) => group.expanded),
      candidateLimit,
    );
    partialResults = preserveBoundedCandidates(boundedBaseFused, baseFused, candidateLimit).slice(0, cappedLimit);
    ensureNotAborted(controller.signal);
    this.setQueryState({
      ...this.queryStates.get(requestId)!,
      phase: lanes.has('graph') ? 'graph' : 'retrieval',
      degraded_lanes: [...degradedLanes].sort(),
      updated_at: new Date().toISOString(),
    });
    let projects: ProjectRecord[] = [];
    let graph: LocalSearchHit[] = [];
    if (lanes.has('graph')) try {
      await this.laneBudget('graph', filters, async () => {
      const seededProjects = new Set(baseFused.flatMap((row) => row.project_ids));
      if (projectIds.length === 1) seededProjects.add(projectIds[0]);
      if (!seededProjects.size) {
        if (!this.fast) await this.searchRead(['graph-indexes', projectIds], () => this.store.ensureGraphSearchIndexes(projectIds), controller.signal, false);
        const graphSeeds = await this.searchRead(['graph-seeds', projectIds, queries, candidateLimit],
          () => this.fast ? this.graphSeedProjects(projectIds, queries) : this.store.searchGraphSeeds(projectIds, queries, candidateLimit), controller.signal, false);
        for (const seed of graphSeeds) {
          seededProjects.add(seed.project_id);
          if (seededProjects.size >= 4) break;
        }
        if (!seededProjects.size) {
          for (const projectId of await this.searchRead(['memory-seeds', projectIds, queries],
            () => this.store.searchMemorySeedProjects(projectIds, queries, 4), controller.signal, false)) {
            seededProjects.add(projectId);
          }
        }
      }
      const selectedProjects = projectIds.filter((projectId) => seededProjects.has(projectId)).slice(0, 4);
      const linkedProjects = await this.searchRead(['linked-projects', selectedProjects, projectIds],
        () => this.store.linkedProjectIds(selectedProjects, projectIds, Math.max(0, 4 - selectedProjects.length)), controller.signal, false);
      const graphProjectIds = [...selectedProjects, ...linkedProjects].slice(0, 4);
      projects = await Promise.all(graphProjectIds.map((projectId) => this.searchRead(
        ['project', projectId], () => this.ensureProject(projectId), controller.signal, false,
      )));
      graphProjectCount = projects.length;
      graph = !projects.length ? [] : await this.searchRead(['batch-graph', projects, queries, candidateLimit, filters,
        boundedBaseFused.map((hit) => [hit.document_id, hit.url])],
        () => projects.length > 1
          ? this.searchCombinedGraph(projects, query, candidateLimit, boundedBaseFused, queries.slice(1), filters)
          : this.searchMaterializedGraph(projects[0], query, candidateLimit, boundedBaseFused, queries.slice(1), filters), controller.signal);
      });
    } catch (error) {
      if (!isResearchQueryTimeout(error)) throw error;
      degradedLanes.add('graph');
    }
    ensureNotAborted(controller.signal);
    const baseKeys = new Set(baseFused.map((row) => row.url || row.document_id));
    const filteredGraph = filterSearchHits(graph, filters);
    const graphCandidates = !this.embeddings.enabled() && baseKeys.size
      ? filteredGraph.filter((row) => baseKeys.has(row.url || row.document_id))
      : filteredGraph;
    candidateCounts.graph = graphCandidates.length;
    // Partial keyword matching: one list per content type, on the primary query only.
    let anyWords: LocalSearchHit[][] = [], linked: LocalSearchHit[] = [];
    const partialWords = this.fast || this.store.compacted;
    // The same question in the other script, so a Korean question also meets English text by its words.
    const translated = queryVariants.find(value => HANGUL.test(value) !== HANGUL.test(query));
    const wordTexts = [query, ...(translated ? [translated] : []),
      ...queryVariants.filter(value => value !== translated).slice(0, this.fast ? 3 : 0)];
    if (partialWords && (slim || lanes.has('bm25'))) try {
      anyWords = await this.laneBudget('bm25', filters, async () => {
        if (this.fast) return await this.searchProjectsWords(projectIds, wordTexts, candidateLimit, filters, controller.signal, slim || lanes.has('graph'));
        const lists: LocalSearchHit[][] = [];
        for (const text of wordTexts) {
          lists.push(...await this.searchAnyWords(projectIds, text, candidateLimit,
            lanes.has('graph') && projects.length === 1 ? projects[0] : undefined, filters, controller.signal));
        }
        return lists;
      });
      if (slim && projectIds.length > 1) linked = await this.laneBudget('graph', filters,
        () => this.linkedHits(projectIds, anyWords[2], candidateLimit, filters, controller.signal));
    } catch (error) {
      if (!isResearchQueryTimeout(error)) throw error;
      degradedLanes.add(anyWords.length ? 'graph' : 'bm25');
    }
    ensureNotAborted(controller.signal);
    // The word lists stand for the keyword and graph lanes here.
    if (slim) {
      candidateCounts.bm25 = anyWords.reduce((sum, rows, index) => sum + (index % 4 === 2 ? 0 : rows.length), 0);
      const graphHits = [...anyWords.filter((_, index) => index % 4 === 2).flat(), ...linked];
      candidateCounts.graph = graphHits.length;
      graphProjectCount = new Set(graphHits.flatMap(row => row.project_ids)).size;
    }
    const boundedGroups = queryGroups.flatMap((group) => group.bounded);
    const expandedGroups = queryGroups.flatMap((group) => group.expanded);
    const boundedFused = fuseRankedGroups([
      ...boundedGroups,
      graphCandidates.slice(0, cappedLimit),
    ], cappedLimit);
    const expandedFused = fuseRankedGroups([
      ...expandedGroups,
      graphCandidates,
    ], candidateLimit);
    const share = 1 / Math.max(1, queryGroups.length - 1);
    const supplied = new Set(queryVariants.map(normalizeEntityName));
    const groupWeight = (index: number): number => index === 0 || queries[index] === translated ? 1
      : share * (supplied.has(normalizeEntityName(queries[index])) ? 1 : partialWords ? 0.25 : 1);
    const fused = exactTitleFirst(query, partialWords ? fuseWeighted([
      // Slim search: the vector list counts double, because no other list bridges different wording.
      ...queryGroups.flatMap((group, index) => group.expanded.map((rows, lane) => ({ rows, weight: groupWeight(index) * (this.fast && lane === 2 ? 2 : 1) }))),
      { rows: graphCandidates, weight: 1 },
      { rows: linked, weight: 1 },
      // Equal weights on purpose: a higher code weight won on 50 questions and lost on 163 unseen ones.
      ...anyWords.map((rows, index) => ({ rows: filterSearchHits(rows, filters),
        weight: (Math.floor(index * wordTexts.length / anyWords.length) < (translated ? 2 : 1) ? 2 : 1)
          * (this.fast && index % 4 === 3 ? 2 : 1) })),
    ], candidateLimit, this.fast ? 5 : 10) : preserveBoundedCandidates(boundedFused, expandedFused, candidateLimit), partialWords);
    candidateCounts.fused = fused.length;
    partialResults = fused.slice(0, cappedLimit);
    const retrieved = performance.now();
    retrievalFinishedAt = retrieved;
    retrievalComplete = true;
    const completedLanes: RetrievalLane[] = [
      ...this.queryStates.get(requestId)!.completed_lanes,
      ...(lanes.has('graph') && !degradedLanes.has('graph') ? ['graph' as const] : []),
      ...(slim ? (['bm25', 'graph'] as const).filter(lane => !degradedLanes.has('bm25') && !degradedLanes.has(lane)) : []),
    ];
    this.setQueryState({
      ...this.queryStates.get(requestId)!,
      phase: 'rerank',
      completed_lanes: completedLanes,
      degraded_lanes: [...degradedLanes].sort(),
      updated_at: new Date().toISOString(),
    });
    const shouldRerank = rerank && !slim && lanes.has('vector') && Boolean(vectors[0]?.length) && fused.length >= 2;
    if (shouldRerank) reranker = 'local_vector';
    const results = exactTitleFirst(query, shouldRerank
      ? await this.searchRead(['rerank'],
        () => this.rerankCandidates(query, fused, cappedLimit, vectors[0]), controller.signal, false)
      : fused.slice(0, cappedLimit), partialWords);
    const reranked = performance.now();
    const result = {
      request_id: requestId,
      queries,
      results,
      reranker,
      ...(includePreRerank ? { pre_rerank_results: fused.slice(0, cappedLimit) } : {}),
      partial: degradedLanes.size > 0,
      completed_lanes: completedLanes,
      graph_project_count: graphProjectCount,
      degraded_lanes: [...degradedLanes].sort(),
      timings: queryTimings(reranked),
      candidate_counts: candidateCounts,
    };
    this.setQueryState({
      ...this.queryStates.get(requestId)!,
      status: degradedLanes.size > 0 ? 'partial' : 'completed',
      phase: 'complete',
      completed_lanes: completedLanes,
      degraded_lanes: [...degradedLanes].sort(),
      updated_at: new Date().toISOString(),
    });
    return result;
    } catch (error) {
      const state = this.queryStates.get(requestId)!;
      const cancelled = controller.signal.aborted;
      if (cancelled) {
        const incompleteLanes = [...lanes]
          .filter((lane) => !state.completed_lanes.includes(lane));
        for (const lane of incompleteLanes) degradedLanes.add(lane);
      }
      if (cancelled && (partialResults.length || state.completed_lanes.length)) {
        const updatedAt = new Date().toISOString();
        this.setQueryState({
          ...state,
          status: 'partial',
          phase: 'complete',
          degraded_lanes: [...degradedLanes].sort(),
          updated_at: updatedAt,
        });
        const stopped = performance.now();
        return {
          request_id: requestId,
          queries,
          results: partialResults,
          reranker: reranker === 'local_vector' ? 'not_completed' : 'rrf_only',
          partial: true,
          completed_lanes: [...state.completed_lanes],
          incomplete_reason: state.cancel_reason ?? 'caller_cancelled',
          graph_project_count: graphProjectCount,
          degraded_lanes: [...degradedLanes].sort(),
          timings: queryTimings(stopped),
          candidate_counts: { ...candidateCounts },
        };
      }
      this.setQueryState({
        ...state,
        status: cancelled ? 'cancelled' : 'failed',
        degraded_lanes: [...degradedLanes].sort(),
        updated_at: new Date().toISOString(),
        ...(cancelled ? {} : { error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) }),
      });
      if (cancelled) throw new ResearchQueryInterrupted(state.cancel_reason ?? 'caller_cancelled', requestId, state.phase);
      throw error;
    } finally {
      controller.abort();
      signal?.removeEventListener('abort', cancelFromCaller);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (this.queryControllers.get(requestId) === controller) this.queryControllers.delete(requestId);
    }
  }

  async searchGrouped(
    projectIdValue: string,
    groups: Array<{ id: string; query: string; query_variants?: string[]; limit?: number }>,
    includeProjectIds: string[] = [],
    signal?: AbortSignal,
    filters?: ResearchSearchFilters,
  ): Promise<Array<{
    request_id: string;
    id: string;
    query: string;
    results: LocalSearchHit[];
    degraded_lanes: RetrievalLane[];
    timings: { embedding_ms: number; retrieval_ms: number; rerank_ms: number };
    candidate_counts: { exact: number; bm25: number; vector: number; graph: number; fused: number };
  }>> {
    if (!groups.length || groups.length > 20) throw new Error('queries accepts 1-20 groups');
    const ids = new Set<string>();
    for (const group of groups) {
      cleanText(group.id, 'query id', 100);
      if (ids.has(group.id)) throw new Error(`duplicate query id: ${group.id}`);
      ids.add(group.id);
    }
    return await this.store.withRetrievalReadContext(() => mapConcurrent(groups, 2, async (group) => {
      ensureNotAborted(signal);
      const searched = await this.searchBatch(
        projectIdValue,
        group.query,
        group.query_variants ?? [],
        group.limit ?? 10,
        includeProjectIds,
        signal,
        filters,
      );
      return {
        request_id: searched.request_id,
        id: group.id,
        query: group.query,
        results: searched.results,
        degraded_lanes: searched.degraded_lanes,
        timings: searched.timings,
        candidate_counts: searched.candidate_counts,
      };
    }));
  }

  async searchHybridBaseline(
    projectIdValue: string,
    query: string,
    limit: number,
    includeProjectIds: string[] = [],
  ): Promise<LocalSearchHit[]> {
    return (await this.searchBatch(
      projectIdValue,
      query,
      [],
      limit,
      includeProjectIds,
      undefined,
      undefined,
      false,
    )).results;
  }

  async searchLexicalBaseline(
    projectIdValue: string,
    query: string,
    limit: number,
    includeProjectIds: string[] = [],
  ): Promise<LocalSearchHit[]> {
    const projectIds = [...new Set([projectIdValue, ...includeProjectIds])];
    const projects = await Promise.all(projectIds.map((projectId) => this.ensureProject(projectId)));
    const cleanedQuery = cleanText(query, 'query', 400);
    const cappedLimit = Math.min(Math.max(limit, 1), 20);
    const groups = await Promise.all(projects.map(async (project) => (
      await this.store.searchProjectBm25(project.project_id, cleanedQuery, cappedLimit)
    )));
    return groups.flatMap((rows) => rows).slice(0, cappedLimit);
  }
}
