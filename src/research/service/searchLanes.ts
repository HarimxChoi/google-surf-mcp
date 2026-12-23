import { hasScope } from '../searchFilters.js';
import type { LocalSearchFamilies, LocalSearchHit, ProjectRecord, ResearchSearchFilters } from '../contracts.js';
import { embeddingIndexKey, validateEmbeddingBatch } from '../dense.js';
import { normalizeEntityName } from '../entities.js';
import { ResearchStore } from '../store.js';
import { waitForQuery } from '../queryControl.js';
import { cleanText, ensureNotAborted, mapConcurrent } from './common.js';
import { filterSearchHits, retrievalLanes, isResearchQueryTimeout, runRetrievalLane } from './queries.js';
import { type RetrievalLane } from './types.js';
import { fuseRankedGroups, byScore } from './ranking.js';
import { ServiceWordSearch } from './searchWords.js';

// One wording by exact name, all words, vector and graph, each lane on its own.
export abstract class ServiceLaneSearch extends ServiceWordSearch {
  async searchFamilies(
    projectIdValue: string,
    query: string,
    limit: number,
    includeProjectIds: string[] = [],
    preparedQueryVector?: number[] | Promise<number[] | undefined>,
    includeGraph = true,
    signal?: AbortSignal,
    filters?: ResearchSearchFilters,
    onLane?: (lane: RetrievalLane, rows: LocalSearchHit[], complete: boolean, degraded: boolean) => void,
  ): Promise<LocalSearchFamilies> {
    ensureNotAborted(signal);
    const degradedLanes = new Set<RetrievalLane>();
    const projectIds = [...new Set([projectIdValue, ...includeProjectIds])];
    const projects = await Promise.all(projectIds.map((projectId) => this.searchRead(
      ['project', projectId], () => this.ensureProject(projectId), signal, false,
    )));
    const cleanedQuery = cleanText(query, 'query', 400);
    const cappedLimit = Math.min(Math.max(limit, 1), 20);
    const lanes = retrievalLanes(filters);
    const scopes = new Map(await Promise.all(projects.map(async project => [project.project_id,
      hasScope(filters) ? await this.searchRead(['scope', project.project_id, filters],
        () => this.store.retrievalScope(project.project_id, filters!), signal) : undefined] as const)));
    const collect = async (
      lane: RetrievalLane,
      operation: (project: ProjectRecord) => Promise<LocalSearchHit[]>,
      context?: unknown,
    ): Promise<LocalSearchHit[][]> => {
      const groups: LocalSearchHit[][] = projects.map(() => []);
      let completed = 0;
      await mapConcurrent(projects, 2, async (project, index) => {
        ensureNotAborted(signal);
        groups[index] = await runRetrievalLane(lane, degradedLanes, async () => {
          try {
            return await this.laneBudget(lane, filters, () => this.searchRead(
              [lane, project, cleanedQuery, cappedLimit, context, filters], () => operation(project), signal,
            ));
          } catch (error) {
            ensureNotAborted(signal);
            if (lane !== 'vector') throw error;
            degradedLanes.add(lane);
            return [];
          }
        });
        ensureNotAborted(signal);
        completed++;
        onLane?.(lane, filterSearchHits(fuseRankedGroups(groups, cappedLimit, lane), filters),
          completed === projects.length, degradedLanes.has(lane));
      });
      return groups;
    };
    const vector = async (): Promise<LocalSearchHit[][]> => {
      if (!lanes.has('vector') || !this.embeddings.enabled()) return [];
      let model: string | undefined;
      let queryVector: number[] | undefined;
      try {
        model = embeddingIndexKey(this.embeddings);
        queryVector = preparedQueryVector
          ? await waitForQuery(Promise.resolve(preparedQueryVector), signal)
          : await this.searchRead(['embedding', cleanedQuery], () => this.embeddings.embedQuery(cleanedQuery), signal);
        if (queryVector) validateEmbeddingBatch([queryVector], 1);
      } catch (error) {
        ensureNotAborted(signal);
        degradedLanes.add('vector');
      }
      ensureNotAborted(signal);
      if (!queryVector || !model) {
        degradedLanes.add('vector');
        onLane?.('vector', [], true, true);
        return [];
      }
      return await collect('vector', (project) => this.store.searchProjectVector(
        project.project_id, model, queryVector, cappedLimit, scopes.get(project.project_id),
      ), [model, queryVector]);
    };
    let sourceRanks: ReturnType<ResearchStore['searchSourceRanks']> | undefined;
    const sharedSourceRanks = () => sourceRanks ??= this.searchRead(
      ['source-bm25-ranks', cleanedQuery, cappedLimit],
      () => this.store.searchSourceRanks(cleanedQuery, cappedLimit), signal,
    );
    const [exactGroups, bm25Groups, vectorGroups] = await Promise.all([
      lanes.has('exact') ? collect('exact', (project) => this.store.searchProjectExact(
        project.project_id, normalizeEntityName(cleanedQuery), cappedLimit, scopes.get(project.project_id),
      )) : Promise.resolve([]),
      lanes.has('bm25') ? collect('bm25', (project) => this.store.searchProjectBm25(
        project.project_id, cleanedQuery, cappedLimit, projects.length > 1 && !hasScope(filters) ? sharedSourceRanks : undefined,
        scopes.get(project.project_id),
      )) : Promise.resolve([]),
      this.laneBudget('vector', filters, vector).catch(error => {
        if (!isResearchQueryTimeout(error)) throw error;
        degradedLanes.add('vector');
        onLane?.('vector', [], true, true);
        return [];
      }),
    ]);
    ensureNotAborted(signal);
    const seedGroups = projects.map((_project, index) => fuseRankedGroups([
      exactGroups[index] ?? [],
      bm25Groups[index] ?? [],
      vectorGroups[index] ?? [],
    ], cappedLimit));
    const graphGroups = !includeGraph || !lanes.has('graph') ? [] : projects.length > 1
      ? [await runRetrievalLane(
        'graph',
        degradedLanes,
        async () => await this.searchRead(['graph', projects, cleanedQuery, cappedLimit, filters,
          seedGroups.map((group) => group.map((hit) => [hit.document_id, hit.url]))],
          () => this.searchCombinedGraph(projects, cleanedQuery, cappedLimit, seedGroups.flat(), [], filters), signal),
      )]
      : await mapConcurrent(projects, 1, async (project, index) => await runRetrievalLane(
        'graph',
        degradedLanes,
        async () => await this.searchRead(['graph', project, cleanedQuery, cappedLimit, filters,
          seedGroups[index].map((hit) => [hit.document_id, hit.url])],
          () => this.searchMaterializedGraph(project, cleanedQuery, cappedLimit, seedGroups[index], [], filters), signal),
      ));
    ensureNotAborted(signal);
    return {
      exact: filterSearchHits(fuseRankedGroups(exactGroups, cappedLimit, 'exact'), filters),
      bm25: filterSearchHits(fuseRankedGroups(bm25Groups, cappedLimit, 'bm25'), filters),
      vector: filterSearchHits(this.fast ? byScore(vectorGroups, cappedLimit) : fuseRankedGroups(vectorGroups, cappedLimit, 'vector'), filters),
      graph: filterSearchHits(fuseRankedGroups(graphGroups, cappedLimit, 'graph'), filters),
      degraded_lanes: [...degradedLanes].sort(),
    };
  }
}
