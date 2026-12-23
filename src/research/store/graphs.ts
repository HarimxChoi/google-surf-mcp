import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { RecordId, Table, type Surreal } from 'surrealdb';
import { isTransactionConflict } from '../errors.js';
import type {
  GraphAnalysis, GraphArtifact, GraphProjection
} from '../contracts.js';
import { type GraphSearchSeed } from './common.js';
import { SourceStore } from './sources.js';

const GRAPH_SEARCH_KINDS = new Set([
  'plan', 'experiment', 'decision', 'assertion',
  'document', 'task', 'method', 'attempt', 'arm', 'measurement', 'byte_ledger', 'artifact', 'entity',
]);

// Built graphs and their search rows.
export abstract class GraphStore extends SourceStore {
  async markGraphDirty(projectId: string, marker: string): Promise<void> {
    const db = await this.open();
    await db.update(new RecordId('project', projectId)).merge({ graph_dirty_at: marker })
      .retry({ attempts: 5, retryable: isTransactionConflict });
  }

  async currentGraph(projectId: string): Promise<{ projection_id?: string; current: boolean }> {
    const project = await this.getProject(projectId);
    if (!project?.active_graph_projection_id) return { current: false };
    const sourceVersion = project.graph_dirty_at ?? project.updated_at;
    return {
      projection_id: project.active_graph_projection_id,
      current: sourceVersion === project.active_graph_dirty_at,
    };
  }

  private async reconcileGraphProjectionStatuses(db: Surreal): Promise<void> {
    await this.transaction(db, async (tx) => {
      const [rows] = await tx.query<[Array<{ active_graph_projection_id?: string }>]>(
        `SELECT active_graph_projection_id FROM project
         WHERE (status = NONE OR status = 'active') AND active_graph_projection_id != NONE`,
      ).collect();
      const activeIds = [...new Set(rows
        .map((row) => row.active_graph_projection_id)
        .filter((value): value is string => Boolean(value)))];
      if (activeIds.length) {
        await tx.query(
          `UPDATE graph_projection SET status = 'active'
           WHERE projection_id IN $active_ids
             AND (status = NONE OR status != 'active')
             AND (payload_file != NONE OR payload_gzip != NONE)`,
          { active_ids: activeIds },
        ).collect();
        await tx.query(
          `UPDATE graph_projection SET status = 'superseded'
           WHERE status = 'active' AND projection_id NOT IN $active_ids`,
          { active_ids: activeIds },
        ).collect();
      } else {
        await tx.query(
          `UPDATE graph_projection SET status = 'superseded' WHERE status = 'active'`,
        ).collect();
      }
    });
  }

  private async pruneGraphProjections(db: Surreal): Promise<void> {
    const [projects] = await db.query<[Array<{ active_graph_projection_id?: string }>]>(
      `SELECT active_graph_projection_id FROM project
       WHERE (status = NONE OR status = 'active') AND active_graph_projection_id != NONE`,
    ).collect();
    const activeIds = new Set(projects
      .map((project) => project.active_graph_projection_id)
      .filter((value): value is string => Boolean(value)));
    const [projections] = await db.query<[Array<{
      projection_id: string;
      project_ids?: string[];
      payload_file?: string;
      created_at?: string;
    }>]>(
      `SELECT projection_id, project_ids, payload_file, created_at
       FROM graph_projection ORDER BY created_at DESC`,
    ).collect();
    const retained = new Map<string, number>();
    const graphRoot = resolve(this.root, 'graphs');
    for (const projection of projections) {
      if (activeIds.has(projection.projection_id)) continue;
      const projectIds = projection.project_ids ?? [];
      const keep = Boolean(projection.payload_file)
        && projectIds.some((projectId) => (retained.get(projectId) ?? 0) < 2);
      if (keep) {
        for (const projectId of projectIds) {
          retained.set(projectId, (retained.get(projectId) ?? 0) + 1);
        }
        continue;
      }
      if (projection.payload_file) {
        const payloadPath = resolve(graphRoot, projection.payload_file);
        if (payloadPath.startsWith(`${graphRoot}${sep}`)) await rm(payloadPath, { force: true });
      }
      if (!this.compacted) await db.query(
        'DELETE graph_search_node WHERE projection_id = $projection_id',
        { projection_id: projection.projection_id },
      ).collect();
      await db.delete(new RecordId('graph_projection', projection.projection_id));
    }
  }

  private async replaceGraphSearchNodes(
    db: Surreal, projection: GraphProjection, stable = this.compacted, projectIds = projection.project_ids,
  ): Promise<void> {
    if (this.wordsInMemory) return;
    const included = new Set(projectIds);
    if (!stable) {
      await db.query(
        'DELETE graph_search_node WHERE projection_id = $projection_id',
        { projection_id: projection.projection_id },
      ).collect();
    }
    const rows = projection.nodes.filter((node) => (
      node.project_id !== 'shared' && included.has(node.project_id) && GRAPH_SEARCH_KINDS.has(node.kind)
    )).map((node) => {
      const text = `${node.label}\n${node.text?.slice(0, 2_000) ?? ''}\n${node.source_id ?? ''}`;
      const key = stable ? `${node.project_id}\0${node.node_id}` : `${projection.projection_id}\0${node.node_id}`;
      return {
        id: new RecordId('graph_search_node', createHash('sha256').update(key).digest('hex')),
        projection_id: projection.projection_id,
        project_id: node.project_id,
        node_id: node.node_id,
        kind: node.kind,
        index_version: 'catalog-v2',
        text,
        ...(stable ? { text_hash: createHash('sha256').update(`${node.kind}\0${text}`).digest('hex') } : {}),
      };
    });
    let pending = rows;
    if (stable) {
      const [existing] = await db.query<[Array<{ id: RecordId; text_hash?: string }>]>(
        `SELECT id, text_hash FROM graph_search_node WHERE ${projectIds.map((_, n) => `project_id = $p${n}`).join(' OR ') || 'false'}`,
        Object.fromEntries(projectIds.map((id, n) => [`p${n}`, id])),
      ).collect();
      const previous = new Map(existing.map(row => [String(row.id.id), row.text_hash]));
      const wanted = new Set(rows.map(row => String(row.id.id)));
      pending = rows.filter(row => previous.get(String(row.id.id)) !== row.text_hash);
      const stale = [
        ...existing.filter(row => !wanted.has(String(row.id.id))).map(row => row.id),
        ...pending.filter(row => previous.has(String(row.id.id))).map(row => row.id),
      ];
      for (let index = 0; index < stale.length; index += 1_000) {
        await db.query('DELETE $ids', { ids: stale.slice(index, index + 1_000) }).collect();
      }
    }
    for (let index = 0; index < pending.length; index += 1_000) {
      await db.insert(new Table('graph_search_node'), pending.slice(index, index + 1_000));
    }
  }

  // Compact only: old graphs can be built again from the records, so only the graph in use of every project stays.
  async dropOldGraphs(): Promise<number> {
    const db = await this.open();
    const [active, graphs] = await db.query<[string[], Array<{ id: RecordId; projection_id: string; payload_file?: string }>]>(
      `SELECT VALUE active_graph_projection_id FROM project WHERE active_graph_projection_id != NONE;
       SELECT id, projection_id, payload_file FROM graph_projection`,
    ).collect();
    const old = graphs.filter(row => !active.includes(row.projection_id));
    if (old.length) await db.query('DELETE $ids RETURN NONE', { ids: old.map(row => row.id) }).collect();
    for (const row of old) if (row.payload_file) await rm(resolve(this.root, 'graphs', row.payload_file), { force: true });
    return old.length;
  }

  private async readGraphPayload(
    record: Record<string, unknown>,
  ): Promise<GraphArtifact> {
    let compressed: Buffer;
    if (typeof record.payload_file === 'string') {
      compressed = await readFile(resolve(this.root, 'graphs', record.payload_file));
      if (typeof record.payload_sha256 === 'string'
        && createHash('sha256').update(compressed).digest('hex') !== record.payload_sha256) {
        throw new Error('graph payload checksum mismatch');
      }
    } else if (typeof record.payload_gzip === 'string') {
      compressed = Buffer.from(record.payload_gzip, 'base64');
    } else {
      throw new Error('graph payload missing');
    }
    return JSON.parse(gunzipSync(compressed).toString('utf8')) as GraphArtifact;
  }

  async publishGraphProjection(
    projection: GraphProjection,
    analysis: GraphAnalysis,
  ): Promise<{ reused: boolean }> {
    const db = await this.open();
    const projectionId = new RecordId('graph_projection', projection.projection_id);
    const existing = await db.select<Record<string, unknown>>(projectionId);
    const reusable = existing
      ? await this.readGraphPayload(existing).then(
        () => true,
        () => false,
      )
      : false;
    if (reusable) {
      await this.replaceGraphSearchNodes(db, projection);
      for (const projectId of projection.project_ids) {
        await db.update(new RecordId('project', projectId)).merge({
          active_graph_projection_id: projection.projection_id,
          active_graph_dirty_at: projection.source_versions[projectId],
        });
      }
      await this.reconcileGraphProjectionStatuses(db);
      await this.pruneGraphProjections(db);
      return { reused: true };
    }
    const payload = gzipSync(Buffer.from(JSON.stringify({ projection, analysis })), { level: 1 });
    const payloadSha256 = createHash('sha256').update(payload).digest('hex');
    const payloadFile = `${projection.projection_id}-${payloadSha256}.json.gz`;
    const graphRoot = resolve(this.root, 'graphs');
    const payloadPath = resolve(graphRoot, payloadFile);
    const temporaryPath = `${payloadPath}.${process.pid}.${Date.now()}.tmp`;
    await mkdir(graphRoot, { recursive: true });
    let payloadPresent = false;
    try {
      const currentPayload = await readFile(payloadPath);
      payloadPresent = createHash('sha256').update(currentPayload).digest('hex') === payloadSha256;
      if (!payloadPresent) throw new Error('graph payload file checksum mismatch');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    if (!payloadPresent) {
      try {
        await writeFile(temporaryPath, payload);
        await rename(temporaryPath, payloadPath);
      } finally {
        await rm(temporaryPath, { force: true });
      }
    }
    await db.upsert(projectionId).content({
      projection_id: projection.projection_id,
      schema_version: projection.schema_version,
      source_hash: projection.source_hash,
      project_ids: projection.project_ids,
      status: 'indexing',
      node_count: projection.nodes.length,
      edge_count: projection.edges.length,
      engine: analysis.engine,
      payload_file: payloadFile,
      payload_bytes: payload.length,
      payload_sha256: payloadSha256,
      created_at: new Date().toISOString(),
    });
    const activatedAt = new Date().toISOString();
    await this.transaction(db, async (tx) => {
      await tx.update(projectionId).merge({
        status: 'active',
        activated_at: activatedAt,
        elapsed_ms: analysis.elapsed_ms,
        component_count: analysis.component_count,
        strongly_connected_component_count: analysis.strongly_connected_component_count,
        community_count: analysis.community_count,
      });
      for (const projectId of projection.project_ids) {
        await tx.update(new RecordId('project', projectId)).merge({
          active_graph_projection_id: projection.projection_id,
          active_graph_dirty_at: projection.source_versions[projectId],
        });
      }
    });
    await this.replaceGraphSearchNodes(db, projection);
    await this.reconcileGraphProjectionStatuses(db);
    await this.pruneGraphProjections(db);
    return { reused: false };
  }

  async loadGraphArtifact(
    projectionId: string,
    requireActive = true,
  ): Promise<GraphArtifact | undefined> {
    const db = await this.open();
    const value = await db.select<Record<string, unknown>>(
      new RecordId('graph_projection', projectionId),
    );
    if (!value || (requireActive && value.status !== 'active')) return undefined;
    return await this.readGraphPayload(value);
  }

  async validateGraphArtifact(projectionId: string, requireActive = true): Promise<boolean> {
    const db = await this.open();
    const value = await db.select<Record<string, unknown>>(
      new RecordId('graph_projection', projectionId),
    );
    if (!value || (requireActive && value.status !== 'active')) return false;
    try {
      if (typeof value.payload_file === 'string' && typeof value.payload_sha256 === 'string') {
        const payload = await readFile(resolve(this.root, 'graphs', value.payload_file));
        return createHash('sha256').update(payload).digest('hex') === value.payload_sha256;
      }
      await this.readGraphPayload(value);
      return true;
    } catch {
      return false;
    }
  }

  async searchGraphSeeds(
    projectIds: string[],
    queries: string[],
    limit: number,
  ): Promise<GraphSearchSeed[]> {
    if (!projectIds.length || !queries.length) return [];
    const db = await this.open();
    const [projects] = await db.query<[Array<{
      project_id: string;
      active_graph_projection_id?: string;
    }>]>(
      `SELECT project_id, active_graph_projection_id FROM project
       WHERE project_id IN $project_ids AND active_graph_projection_id != NONE`,
      { project_ids: projectIds },
    ).collect();
    const active = new Map(projects.flatMap((project) => project.active_graph_projection_id
      ? [[project.project_id, project.active_graph_projection_id] as const]
      : []));
    const projectionIds = [...new Set(active.values())];
    if (!projectionIds.length) return [];
    const ranked = new Map<string, GraphSearchSeed>();
    const stable = this.compacted;
    for (const query of queries) {
      if (!query) continue;
      const [rows] = await db.query<[Array<{
        projection_id: string;
        project_id: string;
        node_id: string;
        score: number;
      }>]>(
        `SELECT projection_id, project_id, node_id, search::score(0) AS score
         FROM graph_search_node
         WHERE project_id IN $project_ids ${stable ? '' : 'AND projection_id IN $projection_ids'}
           AND text @0@ $query
         ORDER BY score DESC LIMIT $limit`,
        { project_ids: projectIds, projection_ids: projectionIds, query, limit },
      ).collect();
      rows.forEach((row, index) => {
        if (stable) row.projection_id = active.get(row.project_id) ?? row.projection_id;
        if (active.get(row.project_id) !== row.projection_id) return;
        const key = `${row.projection_id}\0${row.node_id}`;
        const contribution = 1 / (60 + index + 1);
        const prior = ranked.get(key);
        ranked.set(key, { ...row, score: (prior?.score ?? 0) + contribution });
      });
    }
    return [...ranked.values()].sort((a, b) => b.score - a.score || a.node_id.localeCompare(b.node_id))
      .slice(0, limit);
  }

  async ensureGraphSearchIndexes(projectIds: string[]): Promise<number> {
    if (!projectIds.length) return 0;
    const db = await this.open();
    const [projects] = await db.query<[Array<{ active_graph_projection_id?: string }>]>(
      `SELECT active_graph_projection_id FROM project
       WHERE project_id IN $project_ids AND active_graph_projection_id != NONE`,
      { project_ids: projectIds },
    ).collect();
    const projectionIds = [...new Set(projects.flatMap((project) => (
      project.active_graph_projection_id ? [project.active_graph_projection_id] : []
    )))];
    let indexed = 0;
    for (const projectionId of projectionIds) {
      const [counts] = await db.query<[Array<{ count: number }>]>(
        this.compacted
          ? `SELECT count() AS count FROM graph_search_node WHERE project_id IN (SELECT VALUE project_id FROM project
             WHERE active_graph_projection_id = $projection_id) GROUP ALL`
          : "SELECT count() AS count FROM graph_search_node WHERE projection_id = $projection_id AND index_version = 'catalog-v2' GROUP ALL",
        { projection_id: projectionId },
      ).collect();
      if (Number(counts[0]?.count ?? 0) > 0) continue;
      const artifact = await this.loadGraphArtifact(projectionId);
      if (!artifact) continue;
      await this.replaceGraphSearchNodes(db, artifact.projection);
      indexed++;
    }
    return indexed;
  }

  async linkedProjectIds(seedProjectIds: string[], scopeProjectIds: string[], limit: number): Promise<string[]> {
    if (!seedProjectIds.length || !scopeProjectIds.length || limit < 1) return [];
    const db = await this.open();
    const [aliases] = await db.query<[Array<{
      project_id: string;
      entity_id: string;
      alias: string;
      normalized_alias: string;
      source: string;
      status: string;
    }>]>(
      `SELECT project_id, entity_id, alias, normalized_alias, source, status
       FROM entity_alias WHERE project_id IN $project_ids AND status = 'active'`,
      { project_ids: scopeProjectIds },
    ).collect();
    const stable = aliases.filter((alias) => alias.source === 'explicit'
      || /^https?:\/\//i.test(alias.alias)
      || /^(?:doi:|arxiv:|pmid:|pmcid:|s2:|scholar:|github:|10\.\d{4,9}\/)/i.test(alias.alias));
    const seedAliases = new Set(stable.filter((alias) => seedProjectIds.includes(alias.project_id))
      .map((alias) => alias.normalized_alias));
    const scores = new Map<string, number>();
    for (const alias of stable) {
      if (seedProjectIds.includes(alias.project_id) || !seedAliases.has(alias.normalized_alias)) continue;
      scores.set(alias.project_id, (scores.get(alias.project_id) ?? 0) + 1);
    }
    return [...scores].sort(([a, left], [b, right]) => right - left || a.localeCompare(b))
      .slice(0, limit).map(([projectId]) => projectId);
  }

  async searchMemorySeedProjects(
    projectIds: string[],
    queries: string[],
    limit: number,
  ): Promise<string[]> {
    if (!projectIds.length || !queries.length) return [];
    const db = await this.open();
    const [plans, experiments, decisions, intents, entities, assertions] = await db.query<[
      Array<{ project_id: string; title?: string; body?: string }>,
      Array<{ project_id: string; name?: string; hypothesis?: string; summary?: string }>,
      Array<{ project_id: string; title?: string; summary?: string }>,
      Array<{ project_id: string; intent?: string }>,
      Array<{ project_id: string; canonical_name?: string; kind?: string }>,
      Array<{ project_id: string; subject?: string; predicate?: string; object?: string; value?: unknown }>,
    ]>(
      `SELECT project_id, title, body FROM plan_revision WHERE project_id IN $project_ids;
       SELECT project_id, name, hypothesis, summary FROM experiment_run WHERE project_id IN $project_ids;
       SELECT project_id, title, summary FROM decision WHERE project_id IN $project_ids;
       SELECT project_id, intent FROM intent_revision WHERE project_id IN $project_ids;
       SELECT project_id, canonical_name, kind FROM entity WHERE project_id IN $project_ids;
       SELECT project_id, subject, predicate, object, value FROM assertion
       WHERE project_id IN $project_ids AND status IN ['suggested', 'confirmed'];`,
      { project_ids: projectIds },
    ).collect();
    const terms = queries.map((query) => query.toLocaleLowerCase()
      .match(/[\p{L}\p{N}_-]{2,}/gu) ?? []).filter((tokens) => tokens.length);
    const scores = new Map<string, number>();
    for (const row of [...plans, ...experiments, ...decisions, ...intents, ...entities, ...assertions]) {
      const text = Object.entries(row).filter(([key]) => key !== 'project_id')
        .map(([, value]) => typeof value === 'string' || typeof value === 'number' ? String(value) : '')
        .join(' ').toLocaleLowerCase();
      const score = Math.max(0, ...terms.map((tokens) => (
        tokens.reduce((sum, term) => sum + (text.includes(term) ? 1 : 0), 0) / tokens.length
      )));
      if (score > 0) scores.set(row.project_id, Math.max(scores.get(row.project_id) ?? 0, score));
    }
    return [...scores].sort(([a, left], [b, right]) => right - left || a.localeCompare(b))
      .slice(0, limit).map(([projectId]) => projectId);
  }
}
