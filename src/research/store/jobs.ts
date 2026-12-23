import { RecordId } from 'surrealdb';
import type {
  KnowledgeJobRecord, KnowledgeJobStatus
} from '../contracts.js';
import type { JobHealth } from '../jobHealth.js';
import { readJobSourceArchive } from '../jobSourceArchive.js';
import { type RecordWithId, withoutId } from './common.js';
import { KnowledgeStore } from './knowledge.js';

// Background jobs and their history.
export abstract class JobStore extends KnowledgeStore {
  async getKnowledgeJob(jobId: string): Promise<KnowledgeJobRecord | undefined> {
    const db = await this.open();
    const value = await db.select<KnowledgeJobRecord>(new RecordId('knowledge_job', jobId));
    return value ? withoutId(value as RecordWithId<KnowledgeJobRecord>) : undefined;
  }

  async getKnowledgeJobByKey(jobKey: string): Promise<KnowledgeJobRecord | undefined> {
    const db = await this.open();
    const [rows] = await db.query<[KnowledgeJobRecord[]]>(
      'SELECT * OMIT id FROM knowledge_job WHERE job_key = $job_key LIMIT 1',
      { job_key: jobKey },
    ).collect();
    return rows[0];
  }

  async putKnowledgeJob(job: KnowledgeJobRecord): Promise<KnowledgeJobRecord> {
    const db = await this.open();
    const value = await db.upsert<KnowledgeJobRecord>(
      new RecordId('knowledge_job', job.job_id),
    ).content(job as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<KnowledgeJobRecord>);
  }

  // Unfinished jobs, and failed ones that are due for another try.
  async listPendingKnowledgeJobs(): Promise<KnowledgeJobRecord[]> {
    const db = await this.open();
    const lists = await db.query<[KnowledgeJobRecord[], KnowledgeJobRecord[], KnowledgeJobRecord[]]>(
      `SELECT * OMIT id FROM knowledge_job WHERE status = 'queued';
       SELECT * OMIT id FROM knowledge_job WHERE status = 'running';
       SELECT * OMIT id FROM knowledge_job WHERE status = 'failed' AND retry_at != NONE AND retry_at <= $now`,
      { now: new Date().toISOString() },
    ).collect();
    return lists.flat().sort((left, right) => left.created_at < right.created_at ? -1 : left.created_at > right.created_at ? 1 : 0);
  }

  // A forgotten project cannot be opened any more, so its unfinished jobs would stop every restart.
  async cancelForgottenJobs(): Promise<void> {
    const db = await this.open();
    const [forgotten] = await db.query<[string[]]>("SELECT VALUE project_id FROM project WHERE status = 'forgotten'").collect();
    if (!forgotten.length) return;
    for (const status of ['queued', 'running', 'failed']) await db.query(
      `UPDATE knowledge_job SET status = 'cancelled', cancel_reason = 'project forgotten', retry_at = NONE, updated_at = $now
       WHERE status = $status AND project_id IN $forgotten RETURN NONE`, { status, forgotten, now: new Date().toISOString() },
    ).collect();
  }

  async jobHealth(): Promise<Omit<JobHealth, 'observed_at'>> {
    const db = await this.open();
    const count = "(SELECT count() AS n FROM knowledge_job WHERE status = ";
    const [queued, running, failed, retrying, oldest] = await db.query<[number, number, number, number, string | undefined]>(
      `RETURN ${count}'queued' GROUP ALL)[0].n ?? 0; RETURN ${count}'running' GROUP ALL)[0].n ?? 0;
       RETURN ${count}'failed' GROUP ALL)[0].n ?? 0; RETURN ${count}'failed' AND retry_at != NONE GROUP ALL)[0].n ?? 0;
       RETURN (SELECT VALUE created_at FROM knowledge_job WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1)[0]`,
    ).collect();
    return { queued, running, retrying, failed: failed - retrying, ...(oldest ? { oldest_unfinished_at: oldest } : {}) };
  }

  // Stopped index jobs that can run again. Of several jobs for one record only the newest is returned, because a run always
  // indexes the current version.
  async listRequeueableJobs(statuses: Array<'cancelled' | 'failed'>, projectId?: string): Promise<KnowledgeJobRecord[]> {
    const db = await this.open();
    const newest = new Map<string, KnowledgeJobRecord>();
    for (const status of statuses) {
      const [rows] = await db.query<[KnowledgeJobRecord[]]>(
        `SELECT * OMIT id FROM knowledge_job WHERE status = $status AND kind = 'retrieval_index'
         AND cancel_reason != 'project forgotten' AND schema_version IN ['catalog-record-v1', 'capture-index-v1'] AND ($project_id = NONE OR project_id = $project_id)`,
        { status, project_id: projectId },
      ).collect();
      for (const row of rows) {
        // One pass covers every queued capture of a project.
        const key = row.schema_version === 'capture-index-v1' ? `${row.project_id}\0capture`
          : `${row.project_id}\0${row.affected_source_ids.join('\0')}`;
        const prior = newest.get(key);
        if (!prior || prior.created_at < row.created_at) newest.set(key, row);
      }
    }
    return [...newest.values()].sort((left, right) => left.created_at < right.created_at ? -1 : 1);
  }

  // Compact only: the current text of every record and page of the project is indexed now. Waiting jobs are done; failed,
  // cancelled and outdated ones have nothing left to tell and are deleted. Jobs that name a failed record stay as they are.
  async settleIndexJobs(projectId: string, sourceSnapshotId: string | undefined, codeReady: boolean, failedRecords: string[], before = '9999'): Promise<{ finished: number; removed: number }> {
    const db = await this.open(), now = new Date().toISOString(), failed = new Set(failedRecords);
    const [jobs] = await db.query<[Array<Pick<KnowledgeJobRecord, 'job_id' | 'kind' | 'status' | 'schema_version' | 'source_hash' | 'affected_source_ids'> & { id: RecordId }>]>(
      `SELECT id, job_id, kind, status, schema_version, source_hash, affected_source_ids FROM knowledge_job
       WHERE project_id = $project_id AND status != 'done' AND created_at < $before`, { project_id: projectId, before },
    ).collect();
    const done: RecordId[] = [], removed: RecordId[] = [], finished = new Set<string>();
    for (const job of jobs) {
      const record = ['catalog-record-v1', 'capture-index-v1'].includes(job.schema_version), current = job.source_hash === sourceSnapshotId;
      if (!['rebuild', 'retrieval_index', 'schema_link', 'graph_projection'].includes(job.kind)) continue;
      if (record ? job.affected_source_ids?.some(id => failed.has(id)) : job.kind === 'rebuild' && current && !codeReady) continue;
      if (record) finished.add(job.job_id);
      const waiting = job.status === 'queued' || job.status === 'running';
      (waiting && (record || (job.kind === 'rebuild' && current)) ? done : removed).push(job.id);
    }
    const [receipts] = finished.size ? await db.query<[Array<{ id: RecordId; index_job_id?: string }>]>(
      "SELECT id, index_job_id FROM operation_receipt WHERE project_id = $project_id AND index_state = 'queued'", { project_id: projectId },
    ).collect() : [[]];
    const updates: Array<[RecordId[], string]> = [
      [done, `UPDATE $ids SET status = 'done', error = NONE, retry_at = NONE, stalled_attempts = 0, revision = (revision ?? 1) + 1, updated_at = $now RETURN NONE`],
      [receipts.filter(row => row.index_job_id && finished.has(row.index_job_id)).map(row => row.id), `UPDATE $ids SET index_state = 'current' RETURN NONE`],
      [removed, 'DELETE $ids RETURN NONE'],
    ];
    for (const [ids, change] of updates) for (let index = 0; index < ids.length; index += 500) {
      await db.query(change, { ids: ids.slice(index, index + 500), now }).collect();
    }
    return { finished: done.length, removed: removed.length };
  }

  async latestKnowledgeJob(
    projectId: string,
    kind: KnowledgeJobRecord['kind'],
  ): Promise<KnowledgeJobRecord | undefined> {
    const db = await this.open();
    const [rows] = await db.query<[KnowledgeJobRecord[]]>(
      `SELECT * OMIT id FROM knowledge_job WITH INDEX job_latest
       WHERE project_id = $project_id AND kind = $kind
       ORDER BY updated_at DESC LIMIT 1`,
      { project_id: projectId, kind },
    ).collect();
    return rows[0];
  }

  async knowledgeJobCounts(projectId: string): Promise<Record<KnowledgeJobStatus, number>> {
    const db = await this.open();
    const [rows] = await db.query<[Array<{
      kind: KnowledgeJobRecord['kind'];
      status: KnowledgeJobStatus;
      updated_at: string;
    }>]>(
      `SELECT kind, status, updated_at FROM knowledge_job
       WHERE project_id = $project_id ORDER BY updated_at DESC`,
      { project_id: projectId },
    ).collect();
    const counts: Record<KnowledgeJobStatus, number> = {
      queued: 0,
      running: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
    };
    const current = new Map<KnowledgeJobRecord['kind'], KnowledgeJobStatus>();
    for (const row of rows) if (!current.has(row.kind)) current.set(row.kind, row.status);
    for (const status of current.values()) counts[status]++;
    return counts;
  }

  async archivedJobSources(job: KnowledgeJobRecord): Promise<string[]> {
    const name = job.affected_sources_archive;
    if (!name) return job.affected_source_ids;
    if (this.jobArchive?.name !== name) this.jobArchive = { name, sources: readJobSourceArchive(this.root, name) };
    const sources = (await this.jobArchive.sources)(job.job_id);
    if (!sources) throw new Error(`job source archive ${name} has no entry for ${job.job_id}`);
    return sources;
  }
}
