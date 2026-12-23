import { createHash, randomUUID } from 'node:crypto';
import { MAX_STALLED_ATTEMPTS } from '../jobHealth.js';
import { jobView } from '../jobView.js';
import { inspectImport, importLines } from '../bulkImport.js';
import { appendFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  KnowledgeJobRecord, KnowledgeJobView, ProjectIndexResult, ProjectRecord
} from '../contracts.js';
import { readCompactMarker, writeCompactMarker, type CompactMarker } from '../compactMarker.js';
import { embeddingIndexKey } from '../dense.js';
import { type ProjectIndexInput, type AssertionInput, stableJson } from './common.js';
import { type CatalogWriteInput } from './types.js';
import { ServiceCapture } from './capture.js';

interface UpdateTally {
  records: number;
  code_projects: number;
  graphs: number;
  vectors_without_text_removed: number;
  jobs: { finished: number; removed: number };
  failures: Array<{ project_id: string; step: string; error: string }>;
}
const newTally = (): UpdateTally => ({ records: 0, code_projects: 0, graphs: 0, vectors_without_text_removed: 0, jobs: { finished: 0, removed: 0 }, failures: [] });

// Long work: start-up recovery, updates after a new version, imports and syncs.
export abstract class ServiceOperations extends ServiceCapture {
  protected async ready(): Promise<void> {
    if (!this.options.enabled) throw new Error('Auto Ontology is disabled (SURF_RESEARCH=false)');
    try {
      await this.store.open();
      this.state = 'ready';
      if (!this.recoveredDirtyProjects) {
        this.recoveredDirtyProjects = true;
        // First, so that no index job encodes every text again only because the label changed.
        if (this.store.embedded && this.embeddings.enabled()) this.schedule(() => this.relabelStaleVectors(true), undefined, true);
        await this.store.cancelForgottenJobs();
        const pendingJobs = await this.settleInterruptedJobs(await this.store.listPendingKnowledgeJobs());
        const pendingRebuildProjects = new Set(pendingJobs
          .filter((job) => job.kind === 'rebuild')
          .map((job) => job.project_id));
        const resumedRetrievals = new Set<string>();
        for (const project of await this.store.listDirtyProjects()) {
          if (!pendingRebuildProjects.has(project.project_id)) this.scheduleGraph(project.project_id);
        }
        // After a quick compact run the update below indexes these projects anyway.
        const update = this.pendingUpdate();
        for (const job of pendingJobs) {
          if (update.has(job.project_id) && ['retrieval_index', 'rebuild'].includes(job.kind)) continue;
          if (job.kind === 'source_sync' || job.kind === 'bulk_import') {
            this.scheduleProjectOperation(job);
          } else if (job.kind === 'retrieval_index' && job.schema_version === 'catalog-record-v1') {
            this.scheduleCatalogIndex(job);
          } else if (job.kind === 'retrieval_index' && job.schema_version === 'capture-index-v1') {
            this.scheduleCaptureIndex(job);
          } else if (job.kind === 'rebuild') {
            this.scheduleSourceIndex(job);
          } else if (job.kind === 'retrieval_index') {
            const family = /^retrieval-v\d+-document-/.test(job.schema_version) ? 'document'
              : /^retrieval-v\d+-code-/.test(job.schema_version) ? 'code' : undefined;
            const key = `${job.project_id}\0${family}`;
            if (!family || resumedRetrievals.has(key)) continue;
            resumedRetrievals.add(key);
            this.schedule(async () => {
              const result = await this.materializeRetrievalIndex(job.project_id, family);
              if (result && result.status !== 'done') return;
              // The index is current now, so older unfinished index jobs of this project have nothing left to do.
              for (const left of pendingJobs) {
                if (left.project_id === job.project_id && left.kind === 'retrieval_index' && left.job_id !== result?.job_id
                  && new RegExp(`^retrieval-v\\d+-${family}-`).test(left.schema_version)) {
                  await this.cancelJob(left.project_id, left.job_id, 'replaced by a newer index of the project');
                }
              }
            });
          } else {
            // Code and graph steps are not resumed by themselves: their rebuild job or the dirty project starts them again.
            await this.cancelJob(job.project_id, job.job_id, 'interrupted; the project update that needs this step starts it again');
          }
        }
        for (const project of await this.store.listProjects()) {
          // Projects indexed before function texts existed, or cut off while writing them.
          if (this.usesFunctionTexts() && project.active_code_snapshot_id && !update.has(project.project_id)
            && project.function_cards_snapshot_id !== project.active_code_snapshot_id) this.scheduleFunctionCards(project.project_id);
          if (project.code_prune_pending && project.active_code_snapshot_id) {
            this.scheduleCodePrune(project.project_id, project.active_code_snapshot_id);
          }
        }
        this.scheduleUpdate([...update]);
        void this.refreshJobHealth();
      }
    } catch (error) {
      this.state = 'unavailable';
      throw error;
    }
  }

  // A job still marked running was cut off with its process. After several such runs it waits for an operator, so one bad job
  // cannot stop every start.
  private async settleInterruptedJobs(jobs: KnowledgeJobRecord[]): Promise<KnowledgeJobRecord[]> {
    const usable: KnowledgeJobRecord[] = [];
    for (const job of jobs) {
      if (job.status === 'running' && (job.stalled_attempts ?? 0) < MAX_STALLED_ATTEMPTS) {
        // Queued again, so that the next start counts as another attempt.
        const target = { project_id: job.project_id, job_id: job.job_id };
        await this.transitionKnowledgeJob({ ...target, status: 'failed', error: 'interrupted before completion' });
        usable.push(await this.transitionKnowledgeJob({ ...target, status: 'queued' }));
        continue;
      }
      if (job.status === 'running' && (job.stalled_attempts ?? 0) >= MAX_STALLED_ATTEMPTS) {
        await this.transitionKnowledgeJob({ project_id: job.project_id, job_id: job.job_id, status: 'failed',
          error: `stopped after ${MAX_STALLED_ATTEMPTS} interrupted runs without a result` });
      } else if (job.status === 'failed') {
        usable.push(await this.transitionKnowledgeJob({ project_id: job.project_id, job_id: job.job_id, status: 'queued' }));
      } else usable.push(job);
    }
    return usable;
  }

  // Puts stopped record and capture index jobs back in the queue, for example after a bulk cancel.
  async requeueJobs(input: { statuses?: Array<'cancelled' | 'failed'>; project_id?: string; dry_run?: boolean } = {}): Promise<{
    matched: number; requeued: number; projects: Record<string, number>;
  }> {
    await this.ready();
    const jobs = await this.store.listRequeueableJobs(input.statuses ?? ['cancelled'], input.project_id);
    const projects: Record<string, number> = {};
    for (const job of jobs) projects[job.project_id] = (projects[job.project_id] ?? 0) + 1;
    if (input.dry_run) return { matched: jobs.length, requeued: 0, projects };
    for (const job of jobs) {
      const queued = await this.transitionKnowledgeJob({ project_id: job.project_id, job_id: job.job_id, status: 'queued', reset_attempts: true });
      if (job.schema_version === 'catalog-record-v1') this.scheduleCatalogIndex(queued);
      else this.scheduleCaptureIndex(queued);
    }
    void this.refreshJobHealth();
    return { matched: jobs.length, requeued: jobs.length, projects };
  }

  // Compact only: brings every index up to date in one pass, instead of job by job after the next start. A project that
  // fails keeps its jobs, and the next start continues them.
  async finishIndexes(log: (message: string) => void = () => {}): Promise<Record<string, unknown>> {
    await this.store.open();
    // Nothing is resumed here: this pass does the same work.
    this.recoveredDirtyProjects = true;
    this.state = 'ready';
    await this.store.cancelForgottenJobs();
    const tally = newTally();
    for (const project of await this.store.listProjects()) {
      await this.finishProject(project, tally, log);
      await this.waitForIdle();
      if (this.fast) await this.buildSearchFiles(project.project_id).catch(error => {
        tally.failures.push({ project_id: project.project_id, step: 'search files', error: String(error) });
      });
    }
    return { ...tally, old_graphs_removed: await this.store.dropOldGraphs() };
  }

  // Projects that a quick compact run left to be indexed.
  private pendingUpdate(): Set<string> {
    const marker = this.store.embedded && this.options.root ? readCompactMarker(this.options.root) : undefined;
    return new Set(marker?.update_pending ? marker.waiting ?? [] : []);
  }

  // One project per background job, so that new records and pages are indexed in between.
  private scheduleUpdate(projectIds: string[]): void {
    const root = this.options.root, save = (change: (marker: CompactMarker) => Partial<CompactMarker>) => {
      const marker = readCompactMarker(root)!;
      writeCompactMarker(root, { ...marker, ...change(marker) });
    };
    for (const id of projectIds) this.schedule(async () => {
      const tries = (readCompactMarker(root)?.tries?.[id] ?? 0) + 1;
      save(marker => ({ tries: { ...marker.tries, [id]: tries } }));
      const project = await this.store.getProject(id);
      // A project that never comes through keeps its jobs for `job requeue`.
      if (project && project.status !== 'forgotten' && tries <= MAX_STALLED_ATTEMPTS) await this.finishProject(project, newTally());
      if (!this.drainRequested) save(marker => ({ waiting: marker.waiting?.filter(other => other !== id) }));
      // A planned stop is not a failed try.
      else save(marker => ({ tries: { ...marker.tries, [id]: tries - 1 } }));
    });
    if (projectIds.length) this.schedule(async () => {
      if (this.drainRequested || this.pendingUpdate().size) return;
      await this.store.dropOldGraphs();
      save(() => ({ update_pending: undefined, waiting: undefined, tries: undefined }));
    });
  }

  private async finishProject(project: ProjectRecord, tally: UpdateTally, log: (message: string) => void = () => {}): Promise<void> {
    const { failures, jobs } = tally;
    const id = project.project_id, source = project.active_source_snapshot_id, started = Date.now(), times: string[] = [];
    const step = async (name: string, run: () => Promise<unknown>): Promise<boolean> => {
      const at = Date.now();
      try { await run(); return true; } catch (error) {
        failures.push({ project_id: id, step: name, error: error instanceof Error ? error.message : String(error) });
        return false;
      } finally { if (Date.now() - at > 1_000) times.push(`${name} ${Math.round((Date.now() - at) / 1_000)} s`); }
    };
    const codeReady = await step('code', async () => {
      if (source && !project.active_code_snapshot_id?.startsWith(source)) { await this.materializeCodeStructure(id, source); tally.code_projects++; }
      else if (this.usesFunctionTexts() && project.active_code_snapshot_id && project.function_cards_snapshot_id !== project.active_code_snapshot_id) {
        await this.writeFunctionCards(id, project.active_code_snapshot_id, await this.store.listCodeSymbols(id));
      }
      // Without fast search the code texts are encoded, which can take hours; that stays a background job.
      if (this.fast && source) await this.materializeRetrievalIndex(id, 'code');
    });
    const failed: string[] = [];
    const indexed = await step('records', async () => {
      for (let after: string | undefined; ;) {
        const page = await this.store.listCatalogAssets(id, { after, limit: 100 });
        for (const { asset_id } of page) {
          if (this.drainRequested) return;
          if (await step(`record ${asset_id}`, async () => {
            const record = await this.store.getCatalogRecord(id, asset_id);
            if (record) await this.indexCatalogRecord(record);
          })) tally.records++; else failed.push(asset_id);
        }
        if (page.length < 100) break;
        after = page[page.length - 1].asset_id;
      }
    }) && await step('vectors', async () => { await this.materializeRetrievalIndex(id, 'document'); tally.vectors_without_text_removed += await this.store.dropLostVectors(id); });
    // A drain ends a step early; the next start does this project again.
    if (this.drainRequested) return;
    if (indexed) {
      const { finished, removed } = await this.store.settleIndexJobs(id, source, codeReady && this.fast, failed, new Date(started).toISOString());
      jobs.finished += finished; jobs.removed += removed;
    }
    await this.invalidateGraph(id, false);
    if (await step('graph', async () => await this.materializeGraph([id]))) tally.graphs++;
    if (Date.now() - started > 5_000) log(`  ${id.slice(0, 40)}: ${times.join(', ')}`);
  }

  // Runs every fast search once, which writes the indexes of larger projects to disk.
  protected async buildSearchFiles(projectId: string): Promise<void> {
    const model = embeddingIndexKey(this.embeddings);
    await this.store.searchDocumentWords(projectId, [['index']], 1);
    await this.store.searchFunctionCards(projectId, [['index']], 1);
    await this.graphWords(projectId);
    if (model) await this.store.searchProjectVector(projectId, model, Array.from({ length: this.embeddings.dimensions() }, (_, n) => n ? 0 : 1), 1);
  }

  async startProjectOperation(projectIdValue: string, request: Record<string, unknown>): Promise<KnowledgeJobView> {
    const project = await this.ensureProject(projectIdValue);
    const hash = createHash('sha256').update(stableJson(request))
      .update(String(request.idempotency_key ?? randomUUID())).digest('hex');
    const job = await this.queueKnowledgeJob({ project_id: project.project_id,
      kind: request.operation === 'import' ? 'bulk_import' : 'source_sync', source_hash: hash,
      schema_version: 'project-operation-v1', algorithm_version: 'v1', request });
    if (job.status === 'queued') this.scheduleProjectOperation(job);
    return jobView(job);
  }

  async importRecords(input: { project_id: string; path: string; dry_run?: boolean; allow_partial?: boolean }) {
    await this.ensureProject(input.project_id);
    const path = resolve(input.path);
    const preview = await inspectImport(path);
    if (input.dry_run !== false) return { preview };
    if (preview.invalid && !input.allow_partial) throw new Error(`import preflight found ${preview.invalid} invalid entries; use dry_run to inspect, correct them or explicitly set allow_partial=true`);
    return { preview, job: await this.startProjectOperation(input.project_id, {
      operation: 'import', path, sha256: preview.sha256, total: preview.valid + preview.invalid,
      idempotency_key: `import:${preview.sha256}`,
      allow_partial: input.allow_partial ?? false }) };
  }

  private async applyImport(job: KnowledgeJobRecord): Promise<boolean> {
    const request = job.request!;
    const path = String(request.path);
    const preview = await inspectImport(path);
    if (preview.sha256 !== request.sha256) throw new Error('import file changed; saved resume token cannot be used for different bytes');
    const directory = join(this.options.root, 'job-imports');
    await mkdir(directory, { recursive: true });
    const logPath = join(directory, `${job.job_id}.jsonl`);
    const counts = { committed: 0, failed: 0, ...(job.result_counts ?? {}) };
    const afterLine = Number(job.request?.after_line ?? 0);
    let processed = job.completed_items ?? 0;
    for await (const row of importLines(path)) {
      if (row.line <= afterLine) continue;
      if (await this.knowledgeJobCancelled(job.job_id)) return false;
      let result: Record<string, unknown>;
      try {
        if (!row.entry) throw new Error(row.error);
        const entry = row.entry;
        const input = { ...entry.record, project_id: job.project_id };
        const record = entry.type === 'catalog' ? await this.writeCatalogRecord(input as CatalogWriteInput)
          : entry.type === 'ontology' ? await this.recordOntologyTerm(input as Parameters<ServiceOperations['recordOntologyTerm']>[0])
            : entry.type === 'assertion' ? await this.recordAssertion(input as AssertionInput)
              : await this.recordEntity(input as Parameters<ServiceOperations['recordEntity']>[0]);
        counts.committed++;
        result = { line: row.line, status: 'committed', record_id: 'record_id' in record ? record.record_id
          : 'term_id' in record ? record.term_id : 'assertion_id' in record ? record.assertion_id : record.entity_id };
      } catch (error) {
        counts.failed++; result = { line: row.line, status: 'failed', error: String(error).slice(0, 2000) };
      }
      await appendFile(logPath, `${JSON.stringify(result)}\n`, { mode: 0o600 });
      processed++;
      const current = (await this.store.getKnowledgeJob(job.job_id))!;
      await this.store.putKnowledgeJob({ ...current, completed_items: processed, total_items: Number(request.total),
        result_counts: counts, request: { ...current.request, after_line: row.line },
        revision: (current.revision ?? 1) + 1, updated_at: new Date().toISOString() });
      if (await this.checkpointKnowledgeJobForDrain(job.project_id, job.job_id, 'import', processed, Number(request.total))) return false;
    }
    if (counts.failed) throw new Error(`import saved ${counts.committed} entries; ${counts.failed} failed. Full per-line receipts: ${logPath}`);
    return true;
  }

  async resumeJob(projectIdValue: string, jobId: string): Promise<KnowledgeJobView> {
    const project = await this.ensureProject(projectIdValue);
    let job = await this.store.getKnowledgeJob(jobId);
    if (!job || job.project_id !== project.project_id) throw new Error('job_id must belong to the project');
    if (!job.request && job.kind !== 'rebuild'
      && !(job.kind === 'retrieval_index' && ['catalog-record-v1', 'capture-index-v1'].includes(job.schema_version))) {
      throw new Error('job has no resumable request; retry the original sync/rebuild command');
    }
    if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'done') {
      job = await this.transitionKnowledgeJob({ project_id: project.project_id, job_id: jobId, status: 'queued', reset_attempts: true });
    }
    if (job.request) this.scheduleProjectOperation(job);
    else if (job.kind === 'rebuild') this.scheduleSourceIndex(job);
    else if (job.schema_version === 'catalog-record-v1') this.scheduleCatalogIndex(job);
    else this.scheduleCaptureIndex(job);
    return jobView(job);
  }

  private scheduleProjectOperation(job: KnowledgeJobRecord): void {
    if (this.scheduledJobIds.has(job.job_id)) return;
    this.scheduledJobIds.add(job.job_id);
    this.schedule(async () => {
      try {
        let current = await this.store.getKnowledgeJob(job.job_id);
        if (!current || ['done', 'cancelled'].includes(current.status) || this.drainRequested) return;
        if (current.status === 'running') current = await this.transitionKnowledgeJob({
          project_id: job.project_id, job_id: job.job_id, status: 'failed', error: 'interrupted; resuming saved request' });
        if (current.status === 'failed') current = await this.transitionKnowledgeJob({
          project_id: job.project_id, job_id: job.job_id, status: 'queued' });
        await this.transitionKnowledgeJob({ project_id: job.project_id, job_id: job.job_id, status: 'running' });
        const request = current.request!;
        await this.updateKnowledgeJobProgress(job.project_id, job.job_id, String(request.operation),
          current.completed_items ?? 0, Number(request.total ?? 1));
        if (request.operation === 'rebuild') await this.rebuildDerivedState(job.project_id);
        else if (request.operation === 'sync') {
          const index = await this.syncProjectOperation(current);
          if (!index) return;
          const parent = (await this.store.getKnowledgeJob(job.job_id))!;
          await this.store.putKnowledgeJob({ ...parent, child_job_ids: [index.job_id],
            result_counts: { stored_files: index.file_count, stored_bytes: index.total_bytes } });
        }
        else if (request.operation === 'import') { if (!await this.applyImport(current)) return; }
        else throw new Error(`unsupported project operation: ${request.operation}`);
        if (await this.knowledgeJobCancelled(job.job_id)) return;
        const latest = (await this.store.getKnowledgeJob(job.job_id))!;
        const total = latest.total_items ?? Number(request.total ?? 1);
        await this.updateKnowledgeJobProgress(job.project_id, job.job_id,
          request.operation === 'sync' ? 'stored' : 'complete', total, total);
        await this.transitionKnowledgeJob({ project_id: job.project_id, job_id: job.job_id, status: 'done' });
      } catch (error) {
        await this.failKnowledgeJob(job.job_id, error);
      } finally { this.scheduledJobIds.delete(job.job_id); }
    });
  }

  private async syncProjectOperation(job: KnowledgeJobRecord): Promise<ProjectIndexResult | undefined> {
    const input = { ...job.request, project_id: job.project_id } as ProjectIndexInput;
    const paths = input.roots?.flatMap(root => (root.include_paths ?? []).map(path => ({ root: root.label, path }))) ?? [];
    const project = await this.ensureProject(job.project_id);
    const chunked = paths.length > 100 && input.roots!.every(root => root.include_paths !== undefined)
      && !input.changed_paths?.length && !input.removed_paths?.length
      && (!project.active_source_snapshot_id || (input.root_mode ?? 'merge') === 'merge');
    if (!chunked) return await this.indexProject(input);
    if (!project.active_source_snapshot_id) await this.indexProject({ project_id: job.project_id,
      roots: input.roots!.map(root => ({ ...root, include_paths: [] })), git_root: input.git_root });
    let result: ProjectIndexResult | undefined;
    for (let offset = Number(job.request?.source_offset ?? 0); offset < paths.length; offset += 100) {
      if (await this.knowledgeJobCancelled(job.job_id)) return undefined;
      const batch = paths.slice(offset, offset + 100);
      await this.updateKnowledgeJobProgress(job.project_id, job.job_id, 'source_batch', offset, paths.length);
      result = await this.indexProject({ ...input, root_mode: 'merge', changed_paths: batch });
      const current = (await this.store.getKnowledgeJob(job.job_id))!;
      const completed = offset + batch.length;
      await this.store.putKnowledgeJob({ ...current, completed_items: completed, total_items: paths.length,
        child_job_ids: [result.job_id], request: { ...current.request, source_offset: completed },
        revision: (current.revision ?? 1) + 1, updated_at: new Date().toISOString() });
      if (await this.checkpointKnowledgeJobForDrain(job.project_id, job.job_id, 'source_batch', completed, paths.length)) return undefined;
    }
    if (!result && job.child_job_ids?.length) {
      // All source chunks were committed before interruption; the final checkpoint owns derived indexing.
      return await this.indexProject({ ...input, changed_paths: paths.slice(-1), root_mode: 'merge' });
    }
    return result;
  }
}
