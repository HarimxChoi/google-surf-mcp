import { RecordId } from 'surrealdb';
import { isTransactionConflict } from '../errors.js';
import type { IntentRevisionRecord, MemorySessionRecord, ProjectRecord, SearchEventRecord } from '../contracts.js';
import { type RecordWithId, withoutId } from './common.js';
import { StoreBase } from './base.js';

// Projects, memory sessions, intents and search events.
export abstract class ProjectStore extends StoreBase {
  async getProject(projectId: string): Promise<ProjectRecord | undefined> {
    const db = await this.open();
    const value = await db.select<ProjectRecord>(new RecordId('project', projectId));
    return value ? withoutId(value as RecordWithId<ProjectRecord>) : undefined;
  }

  async putProject(project: ProjectRecord): Promise<ProjectRecord> {
    const db = await this.open();
    const value = await db.upsert<ProjectRecord>(new RecordId('project', project.project_id))
      .content(project as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<ProjectRecord>);
  }

  async forgetProject(projectId: string, now: string): Promise<ProjectRecord> {
    const db = await this.open();
    const value = await db.update<ProjectRecord>(new RecordId('project', projectId)).merge({
      status: 'forgotten',
      forgot_at: now,
      updated_at: now,
    }).retry({ attempts: 5, retryable: isTransactionConflict });
    await this.searchIndexes.forget(projectId);
    return withoutId(value as RecordWithId<ProjectRecord>);
  }

  async restoreProject(projectId: string, now: string): Promise<ProjectRecord> {
    const db = await this.open();
    const value = await db.update<ProjectRecord>(new RecordId('project', projectId)).patch([
      { op: 'remove', path: '/forgot_at' },
      { op: 'replace', path: '/status', value: 'active' },
      { op: 'replace', path: '/updated_at', value: now },
    ]).retry({ attempts: 5, retryable: isTransactionConflict });
    return withoutId(value as RecordWithId<ProjectRecord>);
  }

  async listProjects(): Promise<ProjectRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[ProjectRecord[]]>(
      `SELECT project_id, name, status, created_at, updated_at,
        active_plan_revision_id, current_plan_asset_id, current_plan_revision_id,
        active_source_snapshot_id, active_code_snapshot_id, code_prune_pending, function_cards_snapshot_id,
        active_graph_projection_id,
        graph_dirty_at, active_graph_dirty_at, catalog_generation, purpose,
        user_constraints, protected_parent_ids
       FROM project WHERE status = NONE OR status = 'active' ORDER BY updated_at DESC`,
    ).collect();
    return rows;
  }

  async updateProjectContext(
    projectId: string,
    patch: Partial<Pick<ProjectRecord, 'purpose' | 'user_constraints' | 'protected_parent_ids'>>,
  ): Promise<ProjectRecord> {
    const db = await this.open();
    const id = new RecordId('project', projectId);
    const current = await db.select<ProjectRecord>(id);
    if (!current) throw new Error(`project not found: ${projectId}`);
    const value = await db.update<ProjectRecord>(id).merge({
      ...patch,
      catalog_generation: Number(current.catalog_generation ?? 0) + 1,
      updated_at: new Date().toISOString(),
    });
    return withoutId(value as RecordWithId<ProjectRecord>);
  }

  async listDirtyProjects(): Promise<ProjectRecord[]> {
    return (await this.listProjects()).filter((project) => (
      !!project.graph_dirty_at && project.graph_dirty_at !== project.active_graph_dirty_at
    ));
  }

  async getMemorySession(memoryHandle: string): Promise<MemorySessionRecord | undefined> {
    const db = await this.open();
    const value = await db.select<MemorySessionRecord>(new RecordId('memory_session', memoryHandle));
    return value ? withoutId(value as RecordWithId<MemorySessionRecord>) : undefined;
  }

  async putMemorySession(session: MemorySessionRecord): Promise<MemorySessionRecord> {
    const db = await this.open();
    const value = await db.upsert<MemorySessionRecord>(
      new RecordId('memory_session', session.memory_handle),
    ).content(session as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<MemorySessionRecord>);
  }

  async listIntentRevisions(memoryHandle: string): Promise<IntentRevisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[IntentRevisionRecord[]]>(
      'SELECT intent_revision_id, memory_handle, project_id, revision, intent, source, status, created_at FROM intent_revision WHERE memory_handle = $memory_handle ORDER BY revision ASC',
      { memory_handle: memoryHandle },
    ).collect();
    return rows;
  }

  async putIntentRevision(
    session: MemorySessionRecord,
    revision: IntentRevisionRecord,
  ): Promise<void> {
    const db = await this.open();
    await db.query(
      'BEGIN TRANSACTION; CREATE ONLY $intent_id CONTENT $intent_data; UPSERT $session_id CONTENT $session_data; COMMIT TRANSACTION;',
      {
        intent_id: new RecordId('intent_revision', revision.intent_revision_id),
        intent_data: revision,
        session_id: new RecordId('memory_session', session.memory_handle),
        session_data: session,
      },
    ).collect();
  }

  async createSearchEvent(data: Record<string, unknown>): Promise<void> {
    const db = await this.open();
    await db.create(new RecordId('search_event', String(data.search_event_id))).content(data);
  }

  async listRecentSearchEvents(projectId: string, limit = 50): Promise<SearchEventRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[SearchEventRecord[]]>(
      `SELECT * OMIT id FROM search_event
       WHERE project_id = $project_id ORDER BY observed_at DESC LIMIT $limit`,
      { project_id: projectId, limit },
    ).collect();
    return rows;
  }

  async listProjectSessions(projectId: string): Promise<MemorySessionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[MemorySessionRecord[]]>(
      `SELECT * OMIT id FROM memory_session
       WHERE project_id = $project_id ORDER BY created_at ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async listProjectIntents(projectId: string): Promise<IntentRevisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[IntentRevisionRecord[]]>(
      `SELECT * OMIT id FROM intent_revision
       WHERE project_id = $project_id ORDER BY created_at ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async projectReadiness(projectId: string) {
    const db = await this.open();
    const [catalog, lexical, vectors, queue, latest] = await db.query<[
      Array<{ count: number }>, Array<{ count: number }>, Array<{ count: number }>,
      Array<{ kind: string; stage?: string; status: string; count: number }>, Array<{ updated_at: string; stage?: string }>,
    ]>(`SELECT count() AS count FROM catalog_asset WHERE project_id = $project_id GROUP ALL;
      SELECT count() AS count FROM project_document WHERE project_id = $project_id AND state = 'lexical_active' GROUP ALL;
      SELECT count() AS count FROM retrieval_vector WHERE project_id = $project_id GROUP ALL;
      SELECT kind, stage, status, count() AS count FROM knowledge_job WHERE project_id = $project_id
        AND status IN ['queued', 'running', 'failed'] GROUP BY kind, stage, status;
      SELECT updated_at, stage FROM knowledge_job WHERE project_id = $project_id ORDER BY updated_at DESC LIMIT 1;`,
    { project_id: projectId }).collect();
    return { project_id: projectId, durable_records: catalog[0]?.count ?? 0,
      lexical_documents: lexical[0]?.count ?? 0, vector_items: vectors[0]?.count ?? 0,
      vector_enabled: this.vectorBackend !== undefined, queue,
      last_progress_at: latest[0]?.updated_at, last_stage: latest[0]?.stage,
      note: 'Durable records, lexical documents and vector chunks have different units; counts are not coverage percentages.' };
  }

  async counts(projectId: string): Promise<{
    searchEvents: number;
    documents: number;
    citationObservations: number;
    sourceEntries: number;
    sessions: number;
    plans: number;
    experiments: number;
    decisions: number;
  }> {
    const db = await this.open();
    const [events, documents, citations, sources, sessions, plans, experiments, decisions] = await db.query<[
      Array<{ count: number }>, Array<{ count: number }>, Array<{ count: number }>,
      Array<{ count: number }>, Array<{ count: number }>, Array<{ count: number }>,
      Array<{ count: number }>, Array<{ count: number }>,
    ]>(
      `SELECT count() AS count FROM search_event WHERE project_id = $project_id GROUP ALL;
       SELECT count() AS count FROM project_document WHERE project_id = $project_id GROUP ALL;
       SELECT count() AS count FROM metadata_observation
       WHERE project_id = $project_id AND kind = 'citation_count' GROUP ALL;
       SELECT count() AS count FROM project_source_entry
       WHERE project_id = $project_id AND active = true GROUP ALL;
       SELECT count() AS count FROM memory_session WHERE project_id = $project_id GROUP ALL;
       SELECT count() AS count FROM plan_revision WHERE project_id = $project_id GROUP ALL;
       SELECT count() AS count FROM experiment_run WHERE project_id = $project_id GROUP ALL;
       SELECT count() AS count FROM decision WHERE project_id = $project_id GROUP ALL;`,
      { project_id: projectId },
    ).collect();
    return {
      searchEvents: Number(events[0]?.count ?? 0),
      documents: Number(documents[0]?.count ?? 0),
      citationObservations: Number(citations[0]?.count ?? 0),
      sourceEntries: Number(sources[0]?.count ?? 0),
      sessions: Number(sessions[0]?.count ?? 0),
      plans: Number(plans[0]?.count ?? 0),
      experiments: Number(experiments[0]?.count ?? 0),
      decisions: Number(decisions[0]?.count ?? 0),
    };
  }
}
