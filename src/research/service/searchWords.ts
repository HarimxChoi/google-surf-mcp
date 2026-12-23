import { queryWords, WordIndex } from '../anyWords.js';
import { hasScope } from '../searchFilters.js';
import type { GraphNodeRecord, LocalSearchHit, ProjectRecord, ResearchSearchFilters } from '../contracts.js';
import { ensureNotAborted, mapConcurrent } from './common.js';
import { byScore } from './ranking.js';
import { ServiceGraphSearch } from './searchGraph.js';

// Finds texts that hold some of the words of a question.
export abstract class ServiceWordSearch extends ServiceGraphSearch {
  // All wordings of a question in one project before the next, because the indexes of several large projects do not fit in memory together.
  // The result has one list per wording and kind of content, best score first; a list per project would give every project the same weight.
  protected async memoryWordLists(projectIds: string[], texts: string[], limit: number, filters: ResearchSearchFilters | undefined, signal: AbortSignal, withGraph: boolean, english: boolean): Promise<LocalSearchHit[][]> {
    const found = await mapConcurrent(projectIds, 2, async projectId => {
      const lists: LocalSearchHit[][] = [];
      for (const text of texts) lists.push(...await this.projectWords(projectId, queryWords(text, 14, english), limit, filters, signal, withGraph));
      return lists;
    });
    return found[0].map((_, index) => byScore(found.map(lists => lists[index]), limit));
  }

  // One project from its indexes in memory: documents, no files, graph records and functions.
  private async projectWords(projectId: string, words: string[][], limit: number, filters: ResearchSearchFilters | undefined, signal: AbortSignal, withGraph: boolean): Promise<LocalSearchHit[][]> {
    ensureNotAborted(signal);
    const scope = hasScope(filters) ? await this.store.retrievalScope(projectId, filters!) : undefined;
    const [documents, records, functions] = await Promise.all([
      this.searchRead(['document-words', projectId, words, limit, filters], () => this.store.searchDocumentWords(projectId, words, limit, scope), signal),
      withGraph ? this.graphRecordWords(projectId, words, limit, filters, signal) : [],
      this.searchRead(['function-words', projectId, words, limit, filters], () => this.store.searchFunctionCards(projectId, words, limit, scope), signal),
    ]);
    return [documents, [], records, functions];
  }

  private async graphRecordWords(projectId: string, words: string[][], limit: number, filters: ResearchSearchFilters | undefined, signal: AbortSignal): Promise<LocalSearchHit[]> {
    const graph = await this.searchRead(['graph-words', projectId], () => this.graphWords(projectId), signal);
    if (!graph) return [];
    const search = (nodes: GraphNodeRecord[], index: WordIndex, base?: WordIndex) => this.graphNodeHits(nodes, new Set([projectId]), filters,
      index.search(words, limit * 5, undefined, base)).slice(0, limit);
    return [
      ...search(graph.nodes, graph.words).filter(hit => !graph.fresh?.withdrawn.has(hit.document_id)),
      ...graph.fresh ? search(graph.fresh.nodes, graph.fresh.words, graph.words) : [],
    ].sort((left, right) => (right.score ?? 0) - (left.score ?? 0)).slice(0, limit);
  }

  // The same from the text index of the database, for a database that runs on its own server. Functions are not indexed there.
  protected async databaseWordLists(projectIds: string[], texts: string[], limit: number, graphProject: ProjectRecord | undefined, filters: ResearchSearchFilters | undefined, signal: AbortSignal): Promise<LocalSearchHit[][]> {
    const lists: LocalSearchHit[][] = [];
    for (const text of texts) {
      const words = queryWords(text);
      lists.push(...(await mapConcurrent(projectIds, 2, async projectId => {
        ensureNotAborted(signal);
        const scope = hasScope(filters) ? await this.store.retrievalScope(projectId, filters!) : undefined;
        const found = await this.searchRead(['any-words', projectId, words, limit, filters],
          () => this.store.searchProjectAnyWords(projectId, words, limit, scope), signal);
        const current = graphProject?.project_id === projectId ? await this.store.currentGraph(projectId) : undefined;
        const artifact = current?.projection_id
          ? this.graphArtifacts.get(current.projection_id) ?? await this.store.loadGraphArtifact(current.projection_id) : undefined;
        const nodes = artifact ? this.graphSearchHits(artifact.projection, text, limit, new Set([projectId]), {}, [], filters,
          this.graphWordIndex(artifact.projection).search(words, limit * 5)) : [];
        return [found.documents, found.sources, nodes, []];
      })).flat());
    }
    return lists;
  }
}
