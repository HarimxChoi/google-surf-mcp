import { randomUUID } from 'node:crypto';
import { retryAt } from '../jobHealth.js';
import { jobView } from '../jobView.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  KnowledgeJobRecord, KnowledgeJobStatus, KnowledgeJobView
} from '../contracts.js';
import { type KnowledgeJobInput, knowledgeJobKey, cleanText } from './common.js';
import { ServiceCore } from './core.js';

// Job records: queue, progress, cancel and finish.
export abstract class ServiceJobs extends ServiceCore {
  protected async checkpointKnowledgeJobForDrain(
    projectId: string,
    jobId: string,
    stage: string,
    completedItems: number,
    totalItems: number,
  ): Promise<boolean> {
    if (!this.drainRequested) return false;
    await this.locked(`job-state:${jobId}`, async () => {
      const job = await this.store.getKnowledgeJob(jobId);
      if (!job || job.project_id !== projectId || job.status !== 'running') return;
      await this.store.putKnowledgeJob({
        ...job,
        status: 'queued',
        // Stopping on request is not a failed attempt.
        stalled_attempts: Math.max(0, (job.stalled_attempts ?? 0) - 1),
        stage,
        completed_items: completedItems,
        total_items: totalItems,
        revision: (job.revision ?? 1) + 1,
        updated_at: new Date().toISOString(),
      });
    });
    return true;
  }

  async jobStatus(projectIdValue: string, jobId: string): Promise<KnowledgeJobView> {
    const project = await this.ensureProject(projectIdValue);
    const job = await this.store.getKnowledgeJob(jobId);
    if (!job || job.project_id !== project.project_id) throw new Error('job_id must belong to the project');
    return jobView(job);
  }

  async jobSources(projectIdValue: string, jobId: string, offset = 0, limit = 100): Promise<{
    job_id: string; source_ids: string[]; total: number; next_offset?: number;
  }> {
    const project = await this.ensureProject(projectIdValue);
    const job = await this.store.getKnowledgeJob(jobId);
    if (!job || job.project_id !== project.project_id) throw new Error('job_id must belong to the project');
    const start = Math.max(0, Math.floor(offset));
    const end = start + Math.min(500, Math.max(1, Math.floor(limit)));
    const sources = await this.store.archivedJobSources(job);
    return { job_id: jobId, source_ids: sources.slice(start, end), total: sources.length,
      ...(end < sources.length ? { next_offset: end } : {}) };
  }

  async waitForJob(
    projectIdValue: string,
    jobId: string,
    afterRevision = 0,
    timeoutMs = 30_000,
  ): Promise<{ job: KnowledgeJobView; timed_out: boolean }> {
    const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), 60_000);
    for (;;) {
      const job = await this.jobStatus(projectIdValue, jobId);
      const revision = job.revision ?? job.attempts;
      if (revision > afterRevision || job.status === 'done' || job.status === 'failed'
        || job.status === 'cancelled') {
        return { job, timed_out: false };
      }
      if (Date.now() >= deadline) return { job, timed_out: true };
      await new Promise((resolveDelay) => setTimeout(resolveDelay, Math.min(250, deadline - Date.now())));
    }
  }

  async cancelJob(
    projectIdValue: string,
    jobId: string,
    reason = 'cancelled by client',
  ): Promise<KnowledgeJobView> {
    const project = await this.ensureProject(projectIdValue);
    return jobView(await this.locked(`job-state:${jobId}`, async () => {
      const job = await this.store.getKnowledgeJob(jobId);
      if (!job || job.project_id !== project.project_id) {
        throw new Error('job_id must belong to the project');
      }
      if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') return job;
      const now = new Date().toISOString();
      return await this.store.putKnowledgeJob({
        ...job,
        status: 'cancelled',
        revision: (job.revision ?? 1) + 1,
        cancel_requested_at: now,
        cancel_reason: cleanText(reason, 'cancel_reason', 500),
        updated_at: now,
      });
    }));
  }

  protected async failKnowledgeJob(jobId: string, error: unknown, sourceId?: string): Promise<void> {
    const job = await this.store.getKnowledgeJob(jobId);
    if (!job || job.status === 'cancelled' || job.status === 'done') return;
    const message = error instanceof Error ? error.message : String(error);
    const traceId = randomUUID();
    const directory = join(this.options.root, 'job-errors');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `${traceId}.json`), JSON.stringify({ job_id: jobId, stage: job.stage,
      source_id: sourceId, message, stack: error instanceof Error ? error.stack : undefined }), { mode: 0o600 });
    await this.store.putKnowledgeJob({ ...job, status: 'failed', error: message.slice(0, 2000), retry_at: retryAt(job, message),
      failures: [...(job.failures ?? []), { stage: job.stage ?? 'unknown', source_id: sourceId,
        message: message.slice(0, 500), trace_id: traceId }].slice(-20),
      revision: (job.revision ?? 1) + 1, updated_at: new Date().toISOString() });
  }

  protected async knowledgeJobCancelled(jobId: string): Promise<boolean> {
    return (await this.store.getKnowledgeJob(jobId))?.status === 'cancelled';
  }

  protected async updateKnowledgeJobProgress(
    projectId: string,
    jobId: string,
    stage: string,
    completedItems: number,
    totalItems: number,
  ): Promise<KnowledgeJobRecord> {
    return await this.locked(`job-state:${jobId}`, async () => {
      const job = await this.store.getKnowledgeJob(jobId);
      if (!job || job.project_id !== projectId) throw new Error('job_id must belong to the project');
      if (job.status !== 'running') return job;
      return await this.store.putKnowledgeJob({
        ...job,
        stage,
        completed_items: completedItems,
        total_items: totalItems,
        revision: (job.revision ?? 1) + 1,
        updated_at: new Date().toISOString(),
      });
    });
  }

  async queueKnowledgeJob(input: KnowledgeJobInput): Promise<KnowledgeJobRecord> {
    const project = await this.ensureProject(input.project_id);
    const sourceHash = cleanText(input.source_hash, 'source_hash', 200);
    const schemaVersion = cleanText(input.schema_version, 'schema_version', 500);
    const algorithmVersion = cleanText(input.algorithm_version, 'algorithm_version', 500);
    const key = knowledgeJobKey({
      project_id: project.project_id,
      kind: input.kind,
      source_hash: sourceHash,
      schema_version: schemaVersion,
      algorithm_version: algorithmVersion,
    });
    return await this.locked(`job:${project.project_id}`, async () => {
      const existing = await this.store.getKnowledgeJobByKey(key);
      if (existing) return existing;
      const now = new Date().toISOString();
      return await this.store.putKnowledgeJob({
        job_id: randomUUID(),
        job_key: key,
        project_id: project.project_id,
        kind: input.kind,
        status: 'queued',
        source_hash: sourceHash,
        schema_version: schemaVersion,
        algorithm_version: algorithmVersion,
        affected_source_ids: [...new Set(input.affected_source_ids ?? [])],
        ...(input.request ? { request: input.request } : {}),
        attempts: 0,
        revision: 1,
        created_at: now,
        updated_at: now,
      });
    });
  }

  async transitionKnowledgeJob(input: {
    project_id: string;
    job_id: string;
    status: KnowledgeJobStatus;
    result_digest?: string;
    result_counts?: Record<string, number>;
    error?: string;
    // An operator's request starts the count of unfinished runs again.
    reset_attempts?: boolean;
  }): Promise<KnowledgeJobRecord> {
    const project = await this.ensureProject(input.project_id);
    return await this.locked(`job-state:${input.job_id}`, async () => {
      const job = await this.store.getKnowledgeJob(input.job_id);
      if (!job || job.project_id !== project.project_id) {
        throw new Error('job_id must belong to the project');
      }
      const allowed: Record<KnowledgeJobStatus, KnowledgeJobStatus[]> = {
        queued: ['running', 'cancelled'],
        running: ['done', 'failed', 'cancelled'],
        done: ['queued'],
        failed: ['queued'],
        cancelled: ['queued'],
      };
      if (!allowed[job.status].includes(input.status)) {
        throw new Error(`invalid job transition: ${job.status} -> ${input.status}`);
      }
      // A finished job that runs again needs its archived source list back.
      const { affected_sources_archive: archived, affected_source_count: _count, ...plain } = job;
      const base = input.status === 'queued' && archived
        ? { ...plain, affected_source_ids: await this.store.archivedJobSources(job) } : job;
      return await this.store.putKnowledgeJob({
        ...base,
        status: input.status,
        attempts: input.status === 'running' ? job.attempts + 1 : job.attempts,
        stalled_attempts: input.status === 'running' ? (job.stalled_attempts ?? 0) + 1
          : input.reset_attempts || input.status === 'done' || job.status === 'cancelled' || job.status === 'done' ? 0 : job.stalled_attempts ?? 0,
        retry_at: input.status === 'failed' ? retryAt(job, input.error ?? '') : undefined,
        revision: (job.revision ?? 1) + 1,
        ...(input.result_digest
          ? { result_digest: cleanText(input.result_digest, 'result_digest', 200) }
          : {}),
        ...(input.result_counts ? { result_counts: input.result_counts } : {}),
        ...(input.error ? { error: cleanText(input.error, 'error', 2_000) } : {}),
        updated_at: new Date().toISOString(),
      });
    });
  }
}
