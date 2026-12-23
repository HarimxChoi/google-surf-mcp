import { WordIndex } from '../anyWords.js';
import { cleanAssertionContext, matchesAssertionContext } from '../answerEvidence.js';
import { matchesScope } from '../searchFilters.js';
import type { GraphNodeRecord, EntityAliasRecord, EntityRecord, GraphProjection, LocalSearchHit, ProjectRecord, ResearchSearchFilters } from '../contracts.js';
import { normalizeEntityName } from '../entities.js';
import { assertionNode, buildSchemaIndex, stableIdentityAliases } from '../graphProjection.js';
import { graphNodeText, type GraphWords } from '../searchIndexes.js';
import {
  graphQuerySeeds, graphSeedNodes, isRetrievableNode, rankGraphProjection
} from '../graphSidecar.js';
import { GRAPH_ALGORITHM_VERSION, ensureNotAborted } from './common.js';
import { byScore } from './ranking.js';
import { ServiceSearchReads } from './searchReads.js';

const SMALL_GRAPH_NODES = 5_000;

// Finds records in project graphs, by their words and by the links between them.
export abstract class ServiceGraphSearch extends ServiceSearchReads {
  protected async searchMaterializedGraph(
    project: ProjectRecord,
    query: string,
    limit: number,
    seedHits: LocalSearchHit[] = [],
    queryVariants: string[] = [],
    filters?: ResearchSearchFilters,
  ): Promise<LocalSearchHit[]> {
    const [current, latest] = await Promise.all([this.store.currentGraph(project.project_id),
      this.store.latestKnowledgeJob(project.project_id, 'graph_projection')]);
    const projectionId = current.current && current.projection_id
      && latest?.algorithm_version === GRAPH_ALGORITHM_VERSION && latest.result_digest === current.projection_id
      ? current.projection_id
      : (await this.materializeGraph([project.project_id])).projection.projection_id;
    const artifact = this.graphArtifacts.get(projectionId)
      ?? await this.store.loadGraphArtifact(projectionId);
    if (!artifact) return [];
    const remembered = this.rememberGraphArtifact(projectionId, artifact);
    const seeds = [...new Set([
      ...queryVariants.flatMap(value => graphQuerySeeds(remembered.projection, value, 2)),
      ...graphSeedNodes(remembered.projection, seedHits.flatMap(hit => [hit.document_id, hit.url])),
    ])];
    return this.graphSearchHits(
      remembered.projection,
      query,
      limit,
      new Set([project.project_id]),
      remembered.analysis.pagerank,
      seeds,
      filters,
    );
  }

  private readonly graphWordIndexes = new WeakMap<GraphProjection, WordIndex>();

  // Built once per graph version and dropped together with the cached graph.
  protected graphWordIndex(projection: GraphProjection): WordIndex {
    let index = this.graphWordIndexes.get(projection);
    if (!index) {
      const { nodes } = projection;
      index = new WordIndex(nodes.length, row => nodes[row].project_id !== 'shared' && isRetrievableNode(nodes[row])
        ? `${nodes[row].label}\n${nodes[row].text?.slice(0, 2_000) ?? ''}` : undefined);
      this.graphWordIndexes.set(projection, index);
    }
    return index;
  }

  // The searchable nodes of a project's graph without its code and edges, plus the facts recorded or withdrawn since it was built.
  // A small graph is brought up to date first; a large one takes minutes and is rebuilt in the background.
  protected async graphWords(projectId: string): Promise<GraphWords | undefined> {
    return await this.store.searchIndexes.graphs.get(projectId, async held => {
      let value = held, save = false;
      const load = async (id: string): Promise<void> => {
        if (value?.id === id) return;
        const projection = (this.graphArtifacts.get(id) ?? await this.store.loadGraphArtifact(id))?.projection;
        // The pointer can move to a graph a moment before that graph is active; keep the previous one until then.
        if (!projection) return;
        const nodes = projection.nodes.filter(node => node.project_id !== 'shared' && node.kind !== 'symbol' && node.kind !== 'source'
          && isRetrievableNode(node)).map(node => node.text && node.text.length > 2_000 ? { ...node, text: node.text.slice(0, 2_000) } : node);
        value = { id, nodes, words: new WordIndex(nodes.length, row => graphNodeText(nodes[row])) };
        save = true;
      };
      let current = await this.store.currentGraph(projectId);
      if (current.projection_id) await load(current.projection_id);
      if (!current.current && (!value || value.nodes.length <= SMALL_GRAPH_NODES)) {
        await this.materializeGraph([projectId]);
        current = await this.store.currentGraph(projectId);
        if (current.projection_id) await load(current.projection_id);
      }
      if (!value) return { value: undefined };
      const marker = current.current ? '' : (await this.store.getProject(projectId))?.graph_dirty_at ?? '';
      if (!marker) return { value: value.fresh ? { ...value, fresh: undefined } : value, save };
      if (value.fresh?.marker === marker) return { value, save };
      const facts = await this.store.listAssertions(projectId), known = new Set(value.nodes.filter(node => node.kind === 'assertion').map(node => node.source_id));
      const nodes = facts.filter(row => !known.has(row.assertion_id)).map(row => assertionNode(projectId, row));
      for (const row of facts) known.delete(row.assertion_id);
      return { value: { ...value, fresh: { marker, nodes, withdrawn: known, words: new WordIndex(nodes.length, row => graphNodeText(nodes[row])) } }, save };
    });
  }

  // Projects whose graph holds all words of a query, best match first.
  protected async graphSeedProjects(projectIds: string[], queries: string[]): Promise<Array<{ project_id: string; score: number }>> {
    const seeds: Array<{ project_id: string; score: number }> = [];
    for (const project_id of projectIds) {
      const graph = await this.graphWords(project_id);
      const score = Math.max(0, ...queries.map(query => graph?.words.search([[query]], 1)[0]?.score ?? 0));
      if (score) seeds.push({ project_id, score });
    }
    return seeds.sort((left, right) => right.score - left.score);
  }

  // What the other searched projects know about the entities behind the best graph hits. Two projects are joined by a shared
  // paper ID, address or given name, under the rule of the combined graph: one entity of the same kind per project, or no link.
  protected async linkedHits(projectIds: string[], hits: LocalSearchHit[], limit: number, filters?: ResearchSearchFilters, signal?: AbortSignal): Promise<LocalSearchHit[]> {
    const seeds = new Map<string, EntityRecord>();
    for (const hit of hits.filter(row => row.kind === 'entity' || row.kind === 'assertion').slice(0, 10)) {
      const name = hit.kind === 'entity' ? hit.document_id : (await this.store.getAssertion(hit.document_id))?.subject;
      const entity = name ? await this.store.findEntity(hit.project_ids[0], name) : undefined;
      if (entity && entity.status !== 'merged') seeds.set(entity.entity_id, entity);
    }
    if (!seeds.size) return [];
    const aliases = new Map<string, EntityAliasRecord[]>();
    for (const projectId of projectIds) {
      for (const row of await this.searchRead(['entity-aliases', projectId], () => this.store.listEntityAliases(projectId), signal)) {
        aliases.set(row.normalized_alias, [...aliases.get(row.normalized_alias) ?? [], row]);
      }
    }
    let kinds: ReturnType<typeof buildSchemaIndex> | undefined;
    const kindOf = async (entity: EntityRecord): Promise<string> => {
      kinds ??= buildSchemaIndex([...new Map((await Promise.all(projectIds.map(id => this.store.listOntologyTerms(id)))).flat()
        .map(term => [term.term_id, term])).values()]);
      const kind = normalizeEntityName(entity.kind);
      return kinds.label_keys.get(`entity_type\0${kind}`) ?? kind;
    };
    const linked = new Map<string, EntityRecord>();
    for (const rows of aliases.values()) {
      if (new Set(rows.map(row => row.project_id)).size < 2 || !rows.some(row => seeds.has(row.entity_id))) continue;
      ensureNotAborted(signal);
      const members = new Map<string, EntityRecord>();
      for (const id of new Set(rows.map(row => row.entity_id))) {
        const entity = await this.store.getEntity(id);
        if (entity && entity.status !== 'merged' && stableIdentityAliases(entity, rows.filter(row => row.entity_id === id)).length) members.set(id, entity);
      }
      for (const seed of seeds.values()) {
        if (!members.has(seed.entity_id)) continue;
        const kind = await kindOf(seed), same: EntityRecord[] = [];
        for (const entity of members.values()) if (await kindOf(entity) === kind) same.push(entity);
        if (new Set(same.map(entity => entity.project_id)).size < same.length) continue;
        for (const entity of same) if (!seeds.has(entity.entity_id)) linked.set(entity.entity_id, entity);
      }
    }
    const found: LocalSearchHit[] = [];
    for (const entity of linked.values()) {
      const graph = await this.searchRead(['graph-words', entity.project_id], () => this.graphWords(entity.project_id), signal);
      if (!graph) continue;
      const facts = await this.store.listEntityAssertions(entity), sources: string[] = [];
      for (const id of new Set(facts.flatMap(fact => fact.evidence_ids))) {
        const evidence = await this.store.getEvidence(id);
        if (evidence) sources.push(evidence.source_id);
      }
      const order = new Map([...new Set([...sources, ...facts.map(fact => fact.assertion_id), entity.entity_id])].map((id, index) => [id, index]));
      const nodes = [...graph.nodes, ...graph.fresh?.nodes ?? []].filter(node => node.source_id && order.has(node.source_id))
        .sort((left, right) => order.get(left.source_id!)! - order.get(right.source_id!)!);
      found.push(...this.graphNodeHits(nodes, new Set([entity.project_id]), filters, nodes.map((_, row) => ({ row, score: 1 / (row + 1) }))));
    }
    return byScore([found, []], limit);
  }

  private graphNodeFilter(projectIds: Set<string>, filters?: ResearchSearchFilters): (node: GraphNodeRecord) => boolean {
    const assertionContext = cleanAssertionContext(filters?.assertion_context);
    return (node) => projectIds.has(node.project_id)
      && matchesScope(filters, `${node.source_id ?? ''} ${node.record_id ?? ''} ${node.label} ${node.text ?? ''}`, node.search_scope)
      && (!assertionContext || (node.kind === 'assertion' && matchesAssertionContext(node.assertion_context, assertionContext)))
      && (!filters?.kinds?.length || filters.kinds.includes(node.kind));
  }

  protected graphNodeHits(nodes: GraphNodeRecord[], projectIds: Set<string>, filters: ResearchSearchFilters | undefined,
    ranked: Array<{ row: number; score: number }>, pagerank: Record<string, number> = {}): LocalSearchHit[] {
    const allowed = this.graphNodeFilter(projectIds, filters);
    return ranked.filter(({ row }) => allowed(nodes[row])).map(({ row, score }) => {
      const node = nodes[row];
      return {
        document_id: node.source_id ?? node.node_id,
        ...(node.record_id ? { record_id: node.record_id, body_handle: node.record_id } : {}),
        ...(node.revision_id ? { revision_id: node.revision_id } : {}),
        title: node.label,
        url: node.url ?? `surf://projects/${node.project_id}/graph/${node.node_id}`,
        description: (node.text ?? node.label).slice(0, 500),
        content: node.text ?? node.label,
        score: score + (pagerank[node.node_id] ?? 0),
        project_ids: [node.project_id],
        source_family: node.kind === 'source' || node.kind === 'symbol'
          ? 'code' as const
          : 'graph' as const,
        retrieval_family: 'graph' as const,
        kind: node.kind,
      };
    });
  }

  protected graphSearchHits(
    projection: GraphProjection,
    query: string,
    limit: number,
    projectIds: Set<string>,
    pagerank: Record<string, number> = {},
    seeds: string[] = [],
    filters?: ResearchSearchFilters,
    ranked?: Array<{ row: number; score: number }>,
  ): LocalSearchHit[] {
    if (ranked) return this.graphNodeHits(projection.nodes, projectIds, filters, ranked, pagerank).slice(0, limit);
    const best = rankGraphProjection(projection, query, limit * 5, seeds, this.graphNodeFilter(projectIds, filters)).slice(0, limit);
    return this.graphNodeHits(best.map(({ node }) => node), projectIds, filters, best.map(({ score }, row) => ({ row, score })), pagerank);
  }

  protected async searchCombinedGraph(
    projects: ProjectRecord[],
    query: string,
    limit: number,
    seedHits: LocalSearchHit[] = [],
    queryVariants: string[] = [],
    filters?: ResearchSearchFilters,
  ): Promise<LocalSearchHit[]> {
    const projectIds = projects.map((project) => project.project_id);
    const projection = await this.exportGraphProjection(projectIds);
    const seeds = [...new Set([...queryVariants.flatMap(value => graphQuerySeeds(projection, value, 2)),
      ...graphSeedNodes(projection, seedHits.flatMap(hit => [hit.document_id, hit.url]))])];
    return this.graphSearchHits(projection, query, limit, new Set(projectIds), {}, seeds, filters);
  }
}
