import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { GraphAnalysis, GraphArtifact, GraphProjection, KnowledgeJobRecord } from '../contracts.js';
import { buildGraphProjection, type ProjectGraphSource } from '../graphProjection.js';
import { isRetrievalGraphEdge, runGraphSidecar } from '../graphSidecar.js';
import { exportInteractiveGraphVisualization } from '../interactiveVisualization.js';
import {
  exportGraphVisualization, exportNeo4jVisualization,
  type GraphVisualizationFormat, type GraphVisualizationView,
} from '../visualization.js';
import { GRAPH_ALGORITHM_VERSION, cleanProjectId } from './common.js';
import { ServiceJobs } from './jobs.js';

function graphProjectionBytes(projection: GraphProjection): number {
  let bytes = 256;
  for (const node of projection.nodes) {
    bytes += 96 + Buffer.byteLength(node.node_id) + Buffer.byteLength(node.project_id)
      + Buffer.byteLength(node.kind) + Buffer.byteLength(node.label)
      + Buffer.byteLength(node.text ?? '') + Buffer.byteLength(node.url ?? '');
  }
  for (const edge of projection.edges) {
    bytes += 72 + Buffer.byteLength(edge.edge_id) + Buffer.byteLength(edge.source)
      + Buffer.byteLength(edge.target) + Buffer.byteLength(edge.type)
      + (edge.evidence_ids?.reduce((sum, id) => sum + Buffer.byteLength(id), 0) ?? 0);
  }
  return bytes;
}

// Builds, keeps and exports project graphs.
export abstract class ServiceGraphs extends ServiceJobs {
  private rememberGraphProjection(key: string, projection: GraphProjection): GraphProjection {
    const shared = this.graphArtifacts.get(projection.projection_id)?.projection ?? projection;
    this.graphCache.clear();
    this.graphCacheBytes = 0;
    this.captureIndexVersions.clear();
    const weight = graphProjectionBytes(shared);
    if (weight <= (this.options.graphCacheMaxBytes ?? 64 * 1024 * 1024)) {
      this.graphCache.set(key, shared);
      this.graphCacheBytes = weight;
    }
    for (const projectionId of this.graphArtifacts.keys()) {
      if (projectionId !== shared.projection_id) this.graphArtifacts.delete(projectionId);
    }
    return shared;
  }

  protected rememberGraphArtifact(projectionId: string, artifact: GraphArtifact): GraphArtifact {
    const cached = [...this.graphCache.values()]
      .find((projection) => projection.projection_id === projectionId);
    const shared = cached && cached !== artifact.projection
      ? { ...artifact, projection: cached }
      : artifact;
    this.graphArtifacts.clear();
    const weight = graphProjectionBytes(shared.projection);
    if (weight <= (this.options.graphCacheMaxBytes ?? 64 * 1024 * 1024)) {
      this.graphArtifacts.set(projectionId, shared);
      this.graphCacheBytes = Math.max(this.graphCacheBytes, weight);
    }
    for (const [key, projection] of this.graphCache) {
      if (projection.projection_id !== projectionId) this.graphCache.delete(key);
    }
    return shared;
  }

  protected async invalidateGraph(projectId: string, schedule = true): Promise<void> {
    for (const key of this.graphCache.keys()) {
      if (key.split('\0').includes(projectId)) this.graphCache.delete(key);
    }
    for (const [key, artifact] of this.graphArtifacts) {
      if (artifact.projection.project_ids.includes(projectId)) this.graphArtifacts.delete(key);
    }
    this.graphCacheBytes = Math.max(
      ...[...this.graphCache.values()].map(graphProjectionBytes),
      ...[...this.graphArtifacts.values()].map((artifact) => graphProjectionBytes(artifact.projection)),
      0,
    );
    await this.store.markGraphDirty(projectId, `${Date.now()}-${randomUUID()}`);
    if (schedule) this.scheduleGraph(projectId);
  }

  protected scheduleGraph(projectId: string): void {
    const pending = this.graphTimers.get(projectId);
    if (pending) clearTimeout(pending);
    const timer = setTimeout(() => {
      this.graphTimers.delete(projectId);
      this.schedule(async () => {
        // One graph after the queued text is indexed, not one per batch.
        if (this.indexBacklog.get(projectId)) this.scheduleGraph(projectId);
        else {
          await this.materializeGraph([projectId]);
          this.scheduleSearchFiles(projectId);
        }
      });
    }, 5_000);
    timer.unref();
    this.graphTimers.set(projectId, timer);
  }

  async exportGraphProjection(projectIdValues: string[]): Promise<GraphProjection> {
    const projectIds = [...new Set(projectIdValues.map(cleanProjectId))].sort();
    if (!projectIds.length) throw new Error('at least one project_id required');
    const key = projectIds.join('\0');
    const cached = this.graphCache.get(key);
    if (cached) {
      const versions = await Promise.all(projectIds.map(async (projectId) => {
        const project = await this.ensureProject(projectId);
        return cached.source_versions[projectId] === (project.graph_dirty_at ?? project.updated_at);
      }));
      if (versions.every(Boolean)) return this.rememberGraphProjection(key, cached);
      this.graphCache.delete(key);
    }
    const sources = await Promise.all(projectIds.map(async (projectId): Promise<ProjectGraphSource> => {
      const project = await this.ensureProject(projectId);
      const [
        sourceSnapshots, sourceEntries, documents, plans, experiments, decisions, sessions, intents, entities,
        aliases, ontologyTerms, evidence, assertions, symbols, codeRelations, catalog,
      ] = await Promise.all([
        this.store.listProjectSourceSnapshots(projectId),
        this.store.listProjectSourceEntries(projectId),
        this.store.listProjectDocuments(projectId),
        this.store.listPlans(projectId),
        this.store.listExperiments(projectId),
        this.store.listDecisions(projectId),
        this.store.listProjectSessions(projectId),
        this.store.listProjectIntents(projectId),
        this.store.listEntities(projectId),
        this.store.listEntityAliases(projectId),
        this.store.listOntologyTerms(projectId),
        this.store.listEvidence(projectId),
        this.store.listAssertions(projectId),
        this.store.listCodeSymbols(projectId),
        this.store.listCodeRelations(projectId),
        this.store.listCatalogGraphRecords(projectId),
      ]);
      return {
        project,
        source_snapshots: sourceSnapshots,
        source_entries: sourceEntries,
        documents,
        plans,
        experiments,
        decisions,
        sessions,
        intents,
        entities,
        aliases,
        ontology_terms: ontologyTerms,
        evidence,
        assertions,
        symbols,
        code_relations: codeRelations,
        catalog_assets: catalog.assets,
        catalog_revisions: catalog.revisions,
      };
    }));
    const projection = buildGraphProjection(sources);
    return this.rememberGraphProjection(key, projection);
  }

  async exportVisualization(input: {
    project_id?: string;
    include_project_ids?: string[];
    all_projects?: boolean;
    format: GraphVisualizationFormat;
    view: GraphVisualizationView;
  }): Promise<{
    format: GraphVisualizationFormat;
    view: GraphVisualizationView;
    projection_id: string;
    project_ids: string[];
    node_count: number;
    edge_count: number;
    path: string;
    files?: string[];
    bytes: number;
    sha256: string;
  }> {
    await this.ready();
    if (input.all_projects && (input.project_id || input.include_project_ids?.length)) {
      throw new Error('all_projects cannot be combined with project_id or include_project_ids');
    }
    const requested = input.all_projects
      ? (await this.listProjects())
        .filter((project) => project.status !== 'forgotten' && project.project_id !== 'inbox')
        .map((project) => project.project_id)
      : [input.project_id, ...(input.include_project_ids ?? [])]
        .filter((projectId): projectId is string => !!projectId);
    const projectIds = [...new Set(requested.map(cleanProjectId))].sort();
    if (!projectIds.length) {
      throw new Error('project_id, include_project_ids, or all_projects=true required');
    }
    await Promise.all(projectIds.map(async (projectId) => await this.ensureProject(projectId)));
    const projection = await this.exportGraphProjection(projectIds);
    const analysis = await runGraphSidecar(projection);
    const scope = projectIds.length === 1
      ? projectIds[0]
      : `combined-${createHash('sha256').update(projectIds.join('\0')).digest('hex').slice(0, 12)}`;
    const exportRoot = resolve(this.options.root, 'exports');
    if (input.format === 'neo4j') {
      const exported = exportNeo4jVisualization(projection, analysis, input.view);
      const path = resolve(
        exportRoot,
        `${scope}-${input.view}-${projection.projection_id}-neo4j`,
      );
      await mkdir(path, { recursive: true });
      const files: string[] = [];
      const digest = createHash('sha256');
      let bytes = 0;
      for (const file of exported.files) {
        const target = resolve(path, file.name);
        const temporaryPath = `${target}.${process.pid}.${Date.now()}.tmp`;
        try {
          await writeFile(temporaryPath, file.content, 'utf8');
          await rename(temporaryPath, target);
        } finally {
          await rm(temporaryPath, { force: true });
        }
        files.push(target);
        bytes += Buffer.byteLength(file.content);
        digest.update(file.name).update('\0').update(file.content).update('\0');
      }
      return {
        format: input.format,
        view: input.view,
        projection_id: projection.projection_id,
        project_ids: projectIds,
        node_count: exported.node_count,
        edge_count: exported.edge_count,
        path,
        files,
        bytes,
        sha256: digest.digest('hex'),
      };
    }
    const exported = input.format === 'html'
      ? exportInteractiveGraphVisualization(projection, analysis, input.view)
      : exportGraphVisualization(projection, analysis, input.format, input.view);
    const extension = input.format === 'dot' ? 'dot' : input.format === 'html' ? 'html' : 'json';
    const path = resolve(
      exportRoot,
      `${scope}-${input.view}-${projection.projection_id}.${extension}`,
    );
    const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
    await mkdir(exportRoot, { recursive: true });
    try {
      await writeFile(temporaryPath, exported.content, 'utf8');
      await rename(temporaryPath, path);
    } finally {
      await rm(temporaryPath, { force: true });
    }
    return {
      format: input.format,
      view: input.view,
      projection_id: projection.projection_id,
      project_ids: projectIds,
      node_count: exported.node_count,
      edge_count: exported.edge_count,
      path,
      bytes: Buffer.byteLength(exported.content),
      sha256: createHash('sha256').update(exported.content).digest('hex'),
    };
  }

  async materializeGraph(projectIdValues: string[]): Promise<{
    projection: GraphProjection;
    analysis?: GraphAnalysis;
    job: KnowledgeJobRecord;
    timings: { export_ms: number; analysis_ms: number; publish_ms: number };
  }> {
    for (const projectId of projectIdValues) {
      const pending = this.graphTimers.get(projectId);
      if (pending) clearTimeout(pending);
      this.graphTimers.delete(projectId);
    }
    const key = [...new Set(projectIdValues)].sort().join('\0');
    return await this.locked(`graph:${key}`, async () => (
      await this.materializeGraphLocked(projectIdValues)
    ));
  }

  private async completeGraphJobs(
    projection: GraphProjection,
    resultCounts: Record<string, number>,
  ): Promise<Map<string, KnowledgeJobRecord>> {
    const jobs = new Map<string, KnowledgeJobRecord>();
    for (const projectId of projection.project_ids) {
      let job = await this.queueKnowledgeJob({
        project_id: projectId,
        kind: 'graph_projection',
        source_hash: projection.source_hash,
        schema_version: projection.schema_version,
        algorithm_version: GRAPH_ALGORITHM_VERSION,
        affected_source_ids: [],
      });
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
      if (job.status === 'running') {
        job = await this.transitionKnowledgeJob({
          project_id: projectId,
          job_id: job.job_id,
          status: 'done',
          result_digest: projection.projection_id,
          result_counts: resultCounts,
        });
      }
      jobs.set(projectId, job);
    }
    return jobs;
  }

  private async materializeGraphLocked(projectIdValues: string[]): Promise<{
    projection: GraphProjection;
    analysis?: GraphAnalysis;
    job: KnowledgeJobRecord;
    timings: { export_ms: number; analysis_ms: number; publish_ms: number };
  }> {
    const exportStarted = Date.now();
    const projection = await this.exportGraphProjection(projectIdValues);
    const exportMs = Date.now() - exportStarted;
    const owner = projection.project_ids[0];
    let job = await this.queueKnowledgeJob({
      project_id: owner,
      kind: 'graph_projection',
      source_hash: projection.source_hash,
      schema_version: projection.schema_version,
      algorithm_version: GRAPH_ALGORITHM_VERSION,
      affected_source_ids: [],
    });
    if (job.status === 'done') {
      const reusable = await this.store.validateGraphArtifact(projection.projection_id, false);
      if (reusable) {
        const artifact = await this.store.loadGraphArtifact(projection.projection_id, false);
        if (!artifact) throw new Error('validated graph artifact unavailable');
        const publishStarted = Date.now();
        await this.store.publishGraphProjection(projection, artifact.analysis);
        this.rememberGraphArtifact(projection.projection_id, artifact);
        const jobs = await this.completeGraphJobs(projection, {
          graph_nodes: projection.nodes.length,
          graph_edges: projection.edges.length,
          graph_communities: artifact.analysis.community_count ?? 0,
        });
        return {
          projection,
          job: jobs.get(owner)!,
          timings: {
            export_ms: exportMs,
            analysis_ms: 0,
            publish_ms: Date.now() - publishStarted,
          },
        };
      }
      job = await this.transitionKnowledgeJob({
        project_id: owner,
        job_id: job.job_id,
        status: 'queued',
      });
    }
    if (job.status === 'running') {
      job = await this.transitionKnowledgeJob({
        project_id: owner,
        job_id: job.job_id,
        status: 'failed',
        error: 'interrupted before completion',
      });
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      job = await this.transitionKnowledgeJob({
        project_id: owner,
        job_id: job.job_id,
        status: 'queued',
      });
    }
    if (job.status === 'queued') {
      job = await this.transitionKnowledgeJob({
        project_id: owner,
        job_id: job.job_id,
        status: 'running',
      });
    }
    try {
      const analysisStarted = Date.now();
      await this.updateKnowledgeJobProgress(owner, job.job_id, 'graph_analysis', 0, projection.nodes.length);
      const analysis = await runGraphSidecar(projection);
      if (await this.knowledgeJobCancelled(job.job_id)) throw new Error(`job ${job.job_id} cancelled`);
      const analysisMs = Date.now() - analysisStarted;
      const publishStarted = Date.now();
      await this.updateKnowledgeJobProgress(
        owner, job.job_id, 'graph_publish', projection.nodes.length, projection.nodes.length,
      );
      // Publication reconciles shared projection status and retention across projects.
      await this.locked('graph:publication\0', async () => (
        await this.store.publishGraphProjection(projection, analysis)
      ));
      this.rememberGraphArtifact(projection.projection_id, { projection, analysis });
      const publishMs = Date.now() - publishStarted;
      const jobs = await this.completeGraphJobs(projection, {
        graph_nodes: projection.nodes.length,
        graph_edges: projection.edges.length,
        graph_communities: analysis.community_count ?? 0,
      });
      return {
        projection,
        analysis,
        job: jobs.get(owner)!,
        timings: { export_ms: exportMs, analysis_ms: analysisMs, publish_ms: publishMs },
      };
    } catch (error) {
      const current = await this.store.getKnowledgeJob(job.job_id);
      if (current?.status === 'running') {
        await this.transitionKnowledgeJob({
          project_id: owner,
          job_id: job.job_id,
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }

  async traverseMaterializedGraph(
    projectionId: string,
    seeds: string[],
    hops: number,
  ): Promise<string[]> {
    await this.ready();
    if (!Number.isInteger(hops) || hops < 1 || hops > 8) throw new Error('hops must be 1..8');
    const artifact = this.graphArtifacts.get(projectionId)
      ?? await this.store.loadGraphArtifact(projectionId);
    if (!artifact) return [];
    this.rememberGraphArtifact(projectionId, artifact);
    const adjacency = new Map<string, Set<string>>();
    for (const edge of artifact.projection.edges) {
      if (!isRetrievalGraphEdge(edge)) continue;
      const source = adjacency.get(edge.source) ?? new Set<string>();
      source.add(edge.target);
      adjacency.set(edge.source, source);
      const target = adjacency.get(edge.target) ?? new Set<string>();
      target.add(edge.source);
      adjacency.set(edge.target, target);
    }
    const visited = new Set(seeds);
    let frontier = [...seeds];
    for (let hop = 0; hop < hops && frontier.length; hop++) {
      const next = new Set<string>();
      for (const node of frontier) {
        for (const neighbor of adjacency.get(node) ?? []) {
          if (!visited.has(neighbor)) next.add(neighbor);
        }
      }
      for (const node of next) visited.add(node);
      frontier = [...next];
    }
    return [...visited];
  }
}
