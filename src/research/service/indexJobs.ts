import type {
  KnowledgeJobRecord
} from '../contracts.js';

import { ServiceIndexing } from './indexing.js';

// Catalog jobs that share one index publication.
const CATALOG_JOB_BATCH = 200;

// Runs the indexing of new pages, records and files in the background, and continues it after a restart.
export abstract class ServiceIndexJobs extends ServiceIndexing {
  protected scheduleCaptureIndex(job: KnowledgeJobRecord): void {
    if (this.scheduledJobIds.has(job.job_id)) return;
    this.scheduledJobIds.add(job.job_id);
    const version = this.captureIndexVersions.get(job.project_id) ?? { requested: 0, completed: 0 };
    this.captureIndexVersions.set(job.project_id, version);
    const requested = ++version.requested;
    this.trackIndexBacklog(job.project_id, 1);
    this.schedule(async () => {
      try {
        const current = await this.store.getKnowledgeJob(job.job_id);
        if (!current || current.status === 'done' || current.status === 'cancelled') return;
        if (current.status === 'queued') {
          await this.transitionKnowledgeJob({ project_id: job.project_id, job_id: job.job_id, status: 'running' });
        }
        if (version.completed < requested) {
          const covered = version.requested;
          await this.materializeRetrievalIndex(job.project_id, 'document');
          if (await this.checkpointKnowledgeJobForDrain(job.project_id, job.job_id, 'embedding', 0, 1)) return;
          version.completed = covered;
        }
        await this.transitionKnowledgeJob({
          project_id: job.project_id, job_id: job.job_id, status: 'done',
          result_counts: { indexed_documents: current.affected_source_ids.length },
        });
      } catch (error) {
        const current = await this.store.getKnowledgeJob(job.job_id);
        if (current?.status === 'running') {
          await this.transitionKnowledgeJob({
            project_id: job.project_id, job_id: job.job_id, status: 'failed',
            error: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      } finally {
        this.trackIndexBacklog(job.project_id, -1);
        this.scheduledJobIds.delete(job.job_id);
      }
    }, undefined, true);
  }

  protected scheduleCatalogIndex(job: KnowledgeJobRecord): void {
    if (this.scheduledJobIds.has(job.job_id)) return;
    this.scheduledJobIds.add(job.job_id);
    const pending = this.catalogBatches.get(job.project_id);
    if (pending) { pending.add(job.job_id); return; }
    const queue = new Set([job.job_id]);
    this.catalogBatches.set(job.project_id, queue);
    this.trackIndexBacklog(job.project_id, 1);
    this.schedule(async () => {
      const completed: KnowledgeJobRecord[] = [];
      const processed = new Set<string>();
      try {
        // A bulk write shares one index publication per batch. A long queue is saved batch by batch, so an interruption
        // costs at most the batch that was running.
        await new Promise(resolveDelay => setTimeout(resolveDelay, 25));
        while (queue.size && processed.size < CATALOG_JOB_BATCH) {
          const id = queue.values().next().value!;
          queue.delete(id);
          processed.add(id);
          let current = await this.store.getKnowledgeJob(id);
          if (!current || ['done', 'cancelled'].includes(current.status)) continue;
          if (current.status === 'failed') current = await this.transitionKnowledgeJob({
            project_id: current.project_id, job_id: id, status: 'queued' });
          if (current.status === 'queued') current = await this.transitionKnowledgeJob({
            project_id: current.project_id, job_id: id, status: 'running' });
          let failed = false;
          let indexed = 0;
          let failedCount = 0;
          try {
            for (let index = 0; index < current.affected_source_ids.length; index++) {
              if (await this.knowledgeJobCancelled(id)) break;
              const assetId = current.affected_source_ids[index];
              await this.updateKnowledgeJobProgress(job.project_id, id, 'indexing', index, current.affected_source_ids.length);
              try {
                const record = await this.store.getCatalogRecord(job.project_id, assetId);
                if (!record) throw new Error('catalog record not found');
                await this.indexCatalogRecord(record);
                indexed++;
              } catch (error) { failed = true; failedCount++; await this.failKnowledgeJob(id, error, assetId); }
              if (await this.checkpointKnowledgeJobForDrain(job.project_id, id, 'indexing', index + 1,
                current.affected_source_ids.length)) return;
            }
            if (failed) {
              const latest = (await this.store.getKnowledgeJob(id))!;
              await this.store.putKnowledgeJob({ ...latest, stage: 'lexical_partial', completed_items: indexed + failedCount,
                total_items: current.affected_source_ids.length, result_counts: { indexed, failed: failedCount },
                revision: (latest.revision ?? 1) + 1, updated_at: new Date().toISOString() });
            }
            if (!failed && !await this.knowledgeJobCancelled(id)) {
              await this.updateKnowledgeJobProgress(job.project_id, id, 'lexical_ready', current.affected_source_ids.length,
                current.affected_source_ids.length);
              completed.push(current);
            }
          } catch (error) { await this.failKnowledgeJob(id, error); }
        }
        if (!completed.length) return;
        const published = await this.materializeRetrievalIndex(job.project_id, 'document');
        // Stopped by a drain: the text of these records is saved, and the next run only publishes it.
        if (published && published.status !== 'done') return;
        for (const current of completed) {
          if (await this.knowledgeJobCancelled(current.job_id)) continue;
          await this.transitionKnowledgeJob({ project_id: job.project_id, job_id: current.job_id,
            status: 'done', result_digest: current.source_hash,
            result_counts: { indexed: current.affected_source_ids.length, failed: 0 } });
          const receipt = await this.store.getOperationReceiptByJobId(current.job_id);
          if (receipt) await this.store.updateOperationReceipt({ ...receipt, index_state: 'current' });
        }
        completed.length = 0;
        await this.invalidateGraph(job.project_id, queue.size > 0);
        if (!queue.size && !this.drainRequested) {
          await this.materializeGraph([job.project_id]);
          this.scheduleSearchFiles(job.project_id);
        }
      } catch (error) {
        for (const current of completed) await this.failKnowledgeJob(current.job_id, error);
      } finally {
        this.trackIndexBacklog(job.project_id, -1);
        this.catalogBatches.delete(job.project_id);
        for (const id of [...processed, ...queue]) this.scheduledJobIds.delete(id);
        for (const id of queue) {
          const next = await this.store.getKnowledgeJob(id);
          if (next && !this.drainRequested) this.scheduleCatalogIndex(next);
        }
      }
    }, undefined, true);
  }

  protected scheduleSourceIndex(job: KnowledgeJobRecord): void {
    if (this.scheduledJobIds.has(job.job_id)) return;
    this.scheduledJobIds.add(job.job_id);
    this.schedule(async () => {
      try {
        let current = await this.store.getKnowledgeJob(job.job_id);
        if (!current || current.status === 'done' || current.status === 'cancelled') return;
        const project = await this.store.getProject(current.project_id);
        if (project?.active_source_snapshot_id !== current.source_hash) {
          await this.cancelJob(current.project_id, current.job_id, 'superseded source snapshot; latest snapshot owns derived indexing');
          return;
        }
        if (current.status === 'queued') {
          current = await this.transitionKnowledgeJob({
            project_id: current.project_id,
            job_id: current.job_id,
            status: 'running',
          });
        }
        await this.updateKnowledgeJobProgress(current.project_id, current.job_id, 'code', 0, 3);
        if (await this.checkpointKnowledgeJobForDrain(
          current.project_id, current.job_id, 'code', 0, 3,
        )) return;
        await this.materializeCodeStructure(current.project_id, current.source_hash);
        if (await this.knowledgeJobCancelled(current.job_id)) return;
        await this.updateKnowledgeJobProgress(current.project_id, current.job_id, 'retrieval', 1, 3);
        if (await this.checkpointKnowledgeJobForDrain(
          current.project_id, current.job_id, 'retrieval', 1, 3,
        )) return;
        await this.materializeRetrievalIndex(current.project_id, 'code');
        if (await this.knowledgeJobCancelled(current.job_id)) return;
        await this.updateKnowledgeJobProgress(current.project_id, current.job_id, 'graph', 2, 3);
        if (await this.checkpointKnowledgeJobForDrain(
          current.project_id, current.job_id, 'graph', 2, 3,
        )) return;
        const graph = await this.materializeGraph([current.project_id]);
        this.scheduleSearchFiles(current.project_id);
        if (await this.knowledgeJobCancelled(current.job_id)) return;
        await this.transitionKnowledgeJob({
          project_id: current.project_id,
          job_id: current.job_id,
          status: 'done',
          result_digest: current.source_hash,
          result_counts: {
            code_sources: current.affected_source_ids.length,
            graph_nodes: graph.projection.nodes.length,
            graph_edges: graph.projection.edges.length,
          },
        });
      } catch (error) {
        const current = await this.store.getKnowledgeJob(job.job_id).catch(() => undefined);
        if (current && current.status !== 'failed' && current.status !== 'done'
          && current.status !== 'cancelled') {
          await this.transitionKnowledgeJob({
            project_id: current.project_id,
            job_id: current.job_id,
            status: 'failed',
            error: error instanceof Error ? error.message : String(error),
          }).catch(() => {});
        }
      } finally {
        this.scheduledJobIds.delete(job.job_id);
      }
    }, () => this.checkpointKnowledgeJobForDrain(job.project_id, job.job_id, 'code', 0, 3));
  }
}
