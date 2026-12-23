import { randomUUID } from 'node:crypto';
import type { LocalSearchFamilies, LocalSearchHit, ProjectRecord, ResearchSearchFilters } from '../contracts.js';
import { embeddingIndexKey, validateEmbeddingBatch } from '../dense.js';
import { queryResponseDeadlineMs, waitForQuery } from '../queryControl.js';
import { cleanText, ensureNotAborted, mapConcurrent } from './common.js';
import { filterSearchHits, HANGUL, isResearchQueryTimeout, retrievalLanes, tuneLocalQueries } from './queries.js';
import { QueryRun } from './queryRun.js';
import { exactTitleFirst, fuseCandidates, fuseRankedGroups, GRAPH_WORDS, preserveBoundedCandidates, WORD_LISTS, type SearchParts } from './ranking.js';
import { ServiceRerank } from './rerank.js';
import type { ResearchQueryState, ResearchSearchBatchResult, RetrievalLane } from './types.js';

// What one question searches, decided before anything runs.
interface SearchPlan {
  projectId: string;
  otherProjectIds: string[];
  projectIds: string[];
  query: string;
  // The question, its other wordings and names found in it: searched by exact name and by vector.
  queries: string[];
  // The wordings that are also searched by their words. `translated` is the one in the other script,
  // so a Korean question also meets English text by its words.
  wordTexts: string[];
  translated?: string;
  supplied: string[];
  filters?: ResearchSearchFilters;
  limit: number;
  candidateLimit: number;
  lanes: Set<RetrievalLane>;
  baseLanes: RetrievalLane[];
  // The default: exact names, vectors and word lists. The word lists stand for the keyword and graph lanes.
  standard: boolean;
  // Lists of texts that hold some of the words. Without them a text must hold all words.
  wordLists: boolean;
}

// Answers a question from stored knowledge.
export abstract class ServiceSearch extends ServiceRerank {
  queryStatus(requestId: string): ResearchQueryState { return this.queries.status(requestId); }

  cancelQuery(requestId: string, reason?: string): ResearchQueryState { return this.queries.cancel(requestId, reason); }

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
    projectId: string,
    query: string,
    queryVariants: string[],
    limit: number,
    otherProjectIds: string[] = [],
    signal?: AbortSignal,
    filters?: ResearchSearchFilters,
    rerank = true,
    includePreRerank = false,
    requestIdValue?: string,
    responseDeadlineMs?: number,
  ): Promise<ResearchSearchBatchResult> {
    const started = performance.now(), id = requestIdValue ? cleanText(requestIdValue, 'request_id', 200) : randomUUID();
    const plan = this.planSearch(projectId, query, queryVariants, limit, otherProjectIds, filters), degraded = new Set<RetrievalLane>();
    // The model loads while the database opens.
    if (this.options.enabled && plan.lanes.has('vector')) void this.embeddings.prepare?.();
    // Files are found once their function texts are written, some time after they were indexed or after an update of this package.
    // Until then the answer says that code is missing.
    if (this.fast && (await Promise.all(plan.projectIds.map(project => this.functionTextsReady(project)))).includes(false)) degraded.add('bm25');
    const run = new QueryRun(this.queries, { ...plan, id, degraded, started, deadlineMs: queryResponseDeadlineMs(responseDeadlineMs), signal });
    try {
      ensureNotAborted(run.signal);
      // Without a graph lane the word lists need nothing from the other lanes, and in a first search both wait for the database.
      const early = plan.standard ? this.searchWordLists(run, plan, []) : undefined;
      early?.catch(() => {});
      const { groups, queryVector } = await this.searchBaseLanes(run, plan);
      const bounded = fuseRankedGroups(groups.flatMap(lists => lists.map(rows => rows.slice(0, plan.limit))), plan.limit);
      const base = fuseRankedGroups(groups.flat(), plan.candidateLimit);
      run.partial = preserveBoundedCandidates(bounded, base, plan.candidateLimit).slice(0, plan.limit);
      ensureNotAborted(run.signal);
      run.update({ phase: plan.lanes.has('graph') ? 'graph' : 'retrieval' });
      const graph = await this.searchGraphLane(run, plan, bounded, base);
      ensureNotAborted(run.signal);
      const words = await (early ?? this.searchWordLists(run, plan, graph.projects));
      ensureNotAborted(run.signal);
      const fused = this.mergeParts(run, plan, base, { groups, graph: graph.hits, ...words });
      run.partial = fused.slice(0, plan.limit);
      run.retrievalFinished();
      run.update({ phase: 'rerank', completed_lanes: [
        ...this.queries.status(id).completed_lanes,
        ...(plan.lanes.has('graph') && !run.degraded.has('graph') ? ['graph' as const] : []),
        ...(plan.standard ? (['bm25', 'graph'] as const).filter(lane => !run.degraded.has('bm25') && !run.degraded.has(lane)) : []),
      ] });
      let results = fused.slice(0, plan.limit);
      if (rerank && !plan.standard && plan.lanes.has('vector') && queryVector?.length && fused.length >= 2) {
        run.reranker = 'local_vector';
        results = await this.searchRead(['rerank'], () => this.rerankCandidates(query, fused, plan.limit, queryVector), run.signal, false);
      }
      return run.finish(exactTitleFirst(query, results, plan.wordLists), includePreRerank ? fused.slice(0, plan.limit) : undefined);
    } catch (error) {
      return run.stop(error);
    } finally {
      run.close();
    }
  }

  private planSearch(projectId: string, query: string, queryVariants: string[], limit: number, otherProjectIds: string[], filters?: ResearchSearchFilters): SearchPlan {
    const cappedLimit = Math.min(Math.max(limit, 1), 20), standard = this.fast && !filters?.retrieval_lanes && !filters?.assertion_context;
    const lanes: Set<RetrievalLane> = standard ? new Set(['exact', 'vector']) : retrievalLanes(filters);
    const translated = queryVariants.find(value => HANGUL.test(value) !== HANGUL.test(query));
    return {
      projectId, otherProjectIds, projectIds: [...new Set([projectId, ...otherProjectIds])], query, translated, supplied: queryVariants, filters, lanes, standard,
      queries: tuneLocalQueries(query, queryVariants),
      wordTexts: [query, ...(translated ? [translated] : []), ...queryVariants.filter(value => value !== translated).slice(0, this.fast ? 3 : 0)],
      limit: cappedLimit,
      candidateLimit: Math.min(40, cappedLimit * 3),
      baseLanes: [...lanes].filter(lane => lane !== 'graph' && (lane !== 'vector' || this.embeddings.enabled())),
      wordLists: this.fast || this.store.compacted,
    };
  }

  // Every wording by exact name, words and vector. `groups` has the lists of one wording in the order exact, bm25, vector, graph.
  private async searchBaseLanes(run: QueryRun, plan: SearchPlan): Promise<{ groups: LocalSearchHit[][][]; queryVector?: number[] }> {
    const { queries, filters } = plan;
    let vectors: Array<number[] | undefined> = queries.map(() => undefined), vectorWork = Promise.resolve(vectors);
    if (plan.lanes.has('vector') && this.embeddings.enabled()) {
      run.embeddingStarted();
      vectorWork = this.searchRead(['query-embeddings', queries], async () => {
        embeddingIndexKey(this.embeddings);
        const generated = this.embeddings.embedQueries ? await this.embeddings.embedQueries(queries)
          : await Promise.all(queries.map(value => this.embeddings.embedQuery(value)));
        validateEmbeddingBatch(generated, queries.length);
        return generated;
      }, run.signal)
        .then((generated: Array<number[] | undefined>) => { if (!run.signal.aborted) vectors = generated; return generated; })
        .catch(() => vectors)
        .finally(() => run.embeddingFinished());
    }
    const groups = await mapConcurrent(queries, 2, async (value, index) => {
      ensureNotAborted(run.signal);
      const families = await waitForQuery(this.searchFamilies(
        plan.projectId, value, plan.candidateLimit, plan.otherProjectIds,
        vectorWork.then(generated => generated[index]), false, run.signal,
        plan.standard ? { ...filters, retrieval_lanes: ['exact', 'vector'] } : filters,
        (lane, rows, complete, degraded) => run.publishLane(index, lane, rows, complete, degraded),
      ), run.signal);
      for (const lane of plan.baseLanes) run.publishLane(index, lane, families[lane], true, families.degraded_lanes.includes(lane));
      return [families.exact, families.bm25, families.vector, families.graph];
    });
    return { groups, queryVector: vectors[0] };
  }

  // Related records by the links between them, starting from what the other lanes found. Only when the graph lane is searched by itself.
  private async searchGraphLane(run: QueryRun, plan: SearchPlan, bounded: LocalSearchHit[], base: LocalSearchHit[]): Promise<{ hits: LocalSearchHit[]; projects: ProjectRecord[] }> {
    const { query, queries, filters, candidateLimit } = plan, found = { hits: [] as LocalSearchHit[], projects: [] as ProjectRecord[] };
    if (!plan.lanes.has('graph')) return found;
    try {
      await this.laneBudget('graph', filters, async () => {
        const ids = await this.graphLaneProjects(plan, base, run.signal);
        const projects = await Promise.all(ids.map(id => this.searchRead(['project', id], () => this.ensureProject(id), run.signal, false)));
        found.projects = projects;
        run.graphProjects = projects.length;
        if (projects.length) found.hits = await this.searchRead(['batch-graph', projects, queries, candidateLimit, filters, bounded.map(hit => [hit.document_id, hit.url])],
          () => projects.length > 1
            ? this.searchCombinedGraph(projects, query, candidateLimit, bounded, queries.slice(1), filters)
            : this.searchMaterializedGraph(projects[0], query, candidateLimit, bounded, queries.slice(1), filters), run.signal);
      });
    } catch (error) {
      if (!isResearchQueryTimeout(error)) throw error;
      run.degraded.add('graph');
    }
    return found;
  }

  // At most four projects: those the other lanes found something in, else those whose graph or memory knows the words, and projects linked to them.
  private async graphLaneProjects({ projectIds, queries, candidateLimit }: SearchPlan, base: LocalSearchHit[], signal: AbortSignal): Promise<string[]> {
    const seeded = new Set(base.flatMap(row => row.project_ids));
    if (projectIds.length === 1) seeded.add(projectIds[0]);
    if (!seeded.size) {
      if (!this.fast) await this.searchRead(['graph-indexes', projectIds], () => this.store.ensureGraphSearchIndexes(projectIds), signal, false);
      const seeds: Array<{ project_id: string }> = await this.searchRead(['graph-seeds', projectIds, queries, candidateLimit],
        () => this.fast ? this.graphSeedProjects(projectIds, queries) : this.store.searchGraphSeeds(projectIds, queries, candidateLimit), signal, false);
      for (const seed of seeds) {
        seeded.add(seed.project_id);
        if (seeded.size >= 4) break;
      }
    }
    if (!seeded.size) {
      for (const id of await this.searchRead(['memory-seeds', projectIds, queries], () => this.store.searchMemorySeedProjects(projectIds, queries, 4), signal, false)) seeded.add(id);
    }
    const selected = projectIds.filter(id => seeded.has(id)).slice(0, 4);
    const linked = await this.searchRead(['linked-projects', selected, projectIds],
      () => this.store.linkedProjectIds(selected, projectIds, Math.max(0, 4 - selected.length)), signal, false);
    return [...selected, ...linked].slice(0, 4);
  }

  // Texts that hold some of the words, one list per wording and kind of content, and what other projects know about the same things.
  private async searchWordLists(run: QueryRun, plan: SearchPlan, graphProjects: ProjectRecord[]): Promise<{ words: LocalSearchHit[][]; linked: LocalSearchHit[] }> {
    const { projectIds, wordTexts, candidateLimit, filters, standard } = plan, found = { words: [] as LocalSearchHit[][], linked: [] as LocalSearchHit[] };
    if (!plan.wordLists || !(standard || plan.lanes.has('bm25'))) return found;
    const withGraph = plan.lanes.has('graph');
    try {
      found.words = await this.laneBudget('bm25', filters, async () => this.fast
        ? await this.memoryWordLists(projectIds, wordTexts, candidateLimit, filters, run.signal, standard || withGraph, !plan.translated)
        : await this.databaseWordLists(projectIds, wordTexts, candidateLimit, withGraph && graphProjects.length === 1 ? graphProjects[0] : undefined, filters, run.signal));
      if (standard && projectIds.length > 1) found.linked = await this.laneBudget('graph', filters,
        () => this.linkedHits(projectIds, found.words[GRAPH_WORDS], candidateLimit, filters, run.signal));
    } catch (error) {
      if (!isResearchQueryTimeout(error)) throw error;
      run.degraded.add(found.words.length ? 'graph' : 'bm25');
    }
    return found;
  }

  private mergeParts(run: QueryRun, plan: SearchPlan, base: LocalSearchHit[], parts: SearchParts): LocalSearchHit[] {
    const { counts } = run, known = new Set(base.map(row => row.url || row.document_id));
    let graph = filterSearchHits(parts.graph, plan.filters);
    // Without vectors the graph only confirms what the words found.
    if (!this.embeddings.enabled() && known.size) graph = graph.filter(row => known.has(row.url || row.document_id));
    counts.graph = graph.length;
    if (plan.standard) {
      const graphHits = [...parts.words.filter((_, index) => index % WORD_LISTS === GRAPH_WORDS).flat(), ...parts.linked];
      counts.bm25 = parts.words.reduce((sum, rows, index) => sum + (index % WORD_LISTS === GRAPH_WORDS ? 0 : rows.length), 0);
      counts.graph = graphHits.length;
      run.graphProjects = new Set(graphHits.flatMap(row => row.project_ids)).size;
    }
    const fused = fuseCandidates(plan, { ...parts, graph }, this.fast);
    counts.fused = fused.length;
    return fused;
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
