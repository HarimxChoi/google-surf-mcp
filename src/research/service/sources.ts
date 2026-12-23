import { createHash } from 'node:crypto';
import { mkdir, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fenceUntrustedContent } from '../../response.js';
import { readDocumentSourceMap } from '../../documentSourceMap.js';
import type { ProjectIndexResult } from '../contracts.js';
import { searchableByPolicy } from '../inventory.js';
import {
  decideRepository, parseGitHubRepositoryUrl, selectedRepositoryPaths, type RepositoryDecision, type RepositoryReadMode
} from '../github.js';
import {
  inventoryProject, inventoryProjectIncremental
} from '../projectInventory.js';
import { type ProjectIndexInput, cleanProjectId } from './common.js';
import { ServiceResearch } from './research.js';

interface RepositoryCandidate {
  title: string;
  url: string;
  description?: string;
  content?: string;
  extraction_quality?: string;
  [key: string]: unknown;
}

// Reads project folders and GitHub repositories.
export abstract class ServiceSources extends ServiceResearch {
  private async indexAdditionalRoot(projectId: string, label: string, path: string): Promise<void> {
    await this.locked('db-write', async () => {
      const project = await this.ensureProject(projectId);
      const snapshot = project.active_source_snapshot_id
        ? await this.store.getSourceSnapshot(project.active_source_snapshot_id)
        : undefined;
      const roots = [...(snapshot?.roots ?? [])];
      if (!roots.some((root) => resolve(root.path) === resolve(path))) roots.push({ label, path });
      await this.indexProjectLocked({ project_id: projectId, roots });
    });
  }

  async prepareRepositoryResults(
    projectIdValue: string | undefined,
    mode: RepositoryReadMode,
    candidates: RepositoryCandidate[],
    allowAutoDownload = true,
  ): Promise<{ rows: RepositoryCandidate[]; decisions: RepositoryDecision[]; queued: boolean }> {
    const matches = candidates.map((row, index) => ({ row, index, repo: parseGitHubRepositoryUrl(row.url) }))
      .filter((match): match is typeof match & { repo: { owner: string; name: string } } => !!match.repo)
      .slice(0, 3);
    if (!matches.length) return { rows: candidates, decisions: [], queued: false };
    const project = await this.ensureProject(projectIdValue);
    const rows = [...candidates];
    const decisions: RepositoryDecision[] = [];
    let queued = false;
    const snapshot = project.active_source_snapshot_id
      ? await this.store.getSourceSnapshot(project.active_source_snapshot_id)
      : undefined;
    const inspected = await Promise.all(matches.map(async (match) => {
      try {
        return { match, repository: await this.repositoryClient.inspect(match.row.url, mode !== 'none') };
      } catch {
        return { match, repository: undefined, failed: true };
      }
    }));
    for (const { match, repository, failed } of inspected) {
      if (failed) {
        decisions.push({
          repository: `${match.repo.owner}/${match.repo.name}`,
          action: 'web_only',
          reason: 'repository metadata unavailable',
        });
        continue;
      }
      if (!repository) continue;
      if (repository.readme) {
        rows[match.index] = {
          ...match.row,
          content: fenceUntrustedContent(
            repository.readme.slice(0, mode === 'full' ? 50_000 : 1_500),
          ),
          extraction_quality: 'abstract',
        };
      }
      let decision = decideRepository(
        repository,
        match.index + 1,
        match.row.description ?? '',
        mode,
        {
          max_source_bytes: this.options.repositoryMaxSourceBytes ?? 20 * 1024 * 1024,
          max_source_files: this.options.repositoryMaxSourceFiles ?? 2_000,
          min_stars: 50,
        },
      );
      if (decision.action === 'queued' && this.options.repositoryAuto === false) {
        decision = { ...decision, action: 'web_only', reason: 'automatic repository indexing disabled' };
      }
      if (decision.action === 'queued' && (!allowAutoDownload || queued)) {
        decision = { ...decision, action: 'web_only', reason: 'automatic repository limit reached' };
      }
      const destination = join(
        this.options.root,
        'repositories',
        project.project_id,
        `${repository.owner.replace(/[^A-Za-z0-9_.-]/g, '_')}__${repository.name.replace(/[^A-Za-z0-9_.-]/g, '_')}`,
      );
      if (decision.action === 'queued'
        && snapshot?.roots.some((root) => resolve(root.path) === resolve(destination))) {
        decision = { ...decision, action: 'web_only', reason: 'repository already indexed' };
      }
      if (decision.action === 'queued') {
        await mkdir(this.options.root, { recursive: true });
        const disk = await statfs(this.options.root);
        const available = Number(disk.bavail) * Number(disk.bsize);
        const required = Math.max(512 * 1024 * 1024, repository.source_bytes * 6);
        if (available < required) {
          decision = { ...decision, action: 'web_only', reason: 'insufficient local storage' };
        }
      }
      if (decision.action === 'queued') {
        const paths = selectedRepositoryPaths(repository, mode === 'full' ? 'full' : 'abstract');
        const key = `${project.project_id}\0${repository.owner}/${repository.name}`.toLowerCase();
        if (this.repositoryJobs.has(key)) {
          decision = { ...decision, action: 'web_only', reason: 'repository indexing already queued' };
        } else {
          this.repositoryJobs.add(key);
          queued = true;
          const label = `gh-${repository.owner}-${repository.name}`
            .replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32);
          // Not recorded in the store, so it also runs during a drain.
          const ingest = async () => {
            try {
              await this.repositoryClient.checkout(repository, paths, destination);
              await this.indexAdditionalRoot(project.project_id, label, destination);
            } catch (error) {
              console.error(
                `[google-surf-mcp] repository indexing failed for ${repository.owner}/${repository.name}:`,
                error instanceof Error ? error.message : error,
              );
              throw error;
            } finally {
              this.repositoryJobs.delete(key);
            }
          };
          this.schedule(ingest, ingest);
        }
      }
      decisions.push(decision);
    }
    return { rows, decisions, queued };
  }

  async indexProject(input: ProjectIndexInput): Promise<ProjectIndexResult> {
    const projectId = cleanProjectId(input.project_id);
    return await this.locked('db-write', async () => await this.indexProjectLocked({
      ...input,
      project_id: projectId,
    }));
  }

  private async indexProjectLocked(input: ProjectIndexInput): Promise<ProjectIndexResult> {
    const project = await this.ensureProject(input.project_id);
    const activeSnapshot = project.active_source_snapshot_id
      ? await this.store.getSourceSnapshot(project.active_source_snapshot_id)
      : undefined;
    const mode = input.root_mode ?? 'merge';
    const requestedRoots = input.roots ?? [];
    const priorRoots = activeSnapshot?.roots ?? [];
    const roots = mode === 'replace'
      ? requestedRoots
      : mode === 'remove'
        ? priorRoots.filter((root) => !requestedRoots.some((removed) => removed.label === root.label))
        : [...new Map([...priorRoots, ...requestedRoots].map((root) => [root.label, root])).values()];
    if (!roots.length) throw new Error('root update would leave the project without indexed roots');
    const gitRoot = input.git_root ?? activeSnapshot?.git_root;
    const hasExplicitDelta = Boolean(input.changed_paths?.length || input.removed_paths?.length);
    if (hasExplicitDelta && mode !== 'merge') {
      throw new Error('changed_paths and removed_paths require root_mode=merge');
    }
    if (hasExplicitDelta && !activeSnapshot) {
      throw new Error('incremental path sync requires an existing source snapshot');
    }
    const inventory = hasExplicitDelta
      ? await inventoryProjectIncremental({
        roots,
        ...(gitRoot ? { git_root: gitRoot } : {}),
        current: await this.store.listProjectSourceEntries(project.project_id),
        changed_paths: input.changed_paths ?? [],
        removed_paths: input.removed_paths ?? [],
      })
      : await inventoryProject({
        roots,
        current: await this.store.listProjectSourceEntries(project.project_id),
        ...(gitRoot ? { git_root: gitRoot } : {}),
      });
    const searchable = inventory.records.filter((record) => (
      record.text !== undefined || record.searchable === true
    ) && searchableByPolicy('structured', record.kind, record.tracked));
    const bodies = new Map<string, string>();
    for (const record of searchable) {
      if (record.content_hash && record.text !== undefined) bodies.set(record.content_hash, record.text);
    }
    const now = new Date().toISOString();
    const snapshotId = activeSnapshot?.inventory_digest === inventory.digest
      ? activeSnapshot.snapshot_id
      : `${project.project_id}-${createHash('sha256')
        .update(`${project.active_source_snapshot_id ?? 'root'}\0${inventory.digest}`)
        .digest('hex').slice(0, 16)}`;
    const kinds = Object.fromEntries([...new Set(inventory.records.map((record) => record.kind))]
      .sort().map((kind) => [kind, inventory.records.filter((record) => record.kind === kind).length]));
    const snapshot = {
      snapshot_id: snapshotId,
      project_id: project.project_id,
      inventory_digest: inventory.digest,
      policy: 'structured' as const,
      status: 'indexing' as const,
      file_count: inventory.records.length,
      collection_count: inventory.records.filter((record) => record.entry_type === 'collection').length,
      searchable_file_count: searchable.length,
      unique_body_count: new Set(searchable.map((record) => record.content_hash).filter(Boolean)).size,
      sensitive_file_count: inventory.records.filter((record) => record.sensitive).length,
      unreadable_file_count: inventory.records.filter((record) => record.unreadable).length,
      total_bytes: inventory.records.reduce((sum, record) => sum + record.size, 0),
      kinds,
      root_labels: inventory.roots.map((root) => root.label),
      roots: inventory.roots,
      ...(inventory.git_root ? { git_root: inventory.git_root } : {}),
      ...(inventory.git ? { git: inventory.git } : {}),
      created_at: now,
    };
    const searchableIds = new Set(searchable.map((record) => record.id));
    let job = await this.queueKnowledgeJob({
      project_id: project.project_id,
      kind: 'rebuild',
      source_hash: snapshotId,
      schema_version: 'source-v1',
      algorithm_version: 'inventory-v1',
      affected_source_ids: inventory.records.map((record) => record.id),
    });
    if (job.status === 'done' && activeSnapshot?.snapshot_id !== snapshotId) {
      throw new Error('completed rebuild job has no matching active snapshot');
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      job = await this.transitionKnowledgeJob({
        project_id: project.project_id,
        job_id: job.job_id,
        status: 'queued',
      });
    }
    if (job.status === 'queued') {
      job = await this.transitionKnowledgeJob({
        project_id: project.project_id,
        job_id: job.job_id,
        status: 'running',
      });
    }
    let write;
    try {
      for (const record of inventory.records) {
        const map = record.text && readDocumentSourceMap(record.source_map, record.text);
        if (map) record.source_map_id = await this.store.putDocumentSourceMap(map);
      }
      write = await this.store.putSourceSnapshot({
        project,
        snapshot,
        entries: inventory.records.map((record) => ({
          entry_id: record.id,
          project_id: project.project_id,
          snapshot_id: snapshotId,
          root: record.root,
          path: record.path,
          size: record.size,
          modified_ms: record.modified_ms,
          kind: record.kind,
          tracked: record.tracked,
          entry_type: record.entry_type,
          searchable: searchableIds.has(record.id),
          sensitive: record.sensitive,
          unreadable: record.unreadable,
          ...(record.content_hash ? { content_hash: record.content_hash } : {}),
          ...(record.source_hash ? { source_hash: record.source_hash, parser_fingerprint: record.parser_fingerprint,
            source_map_id: record.source_map_id,
            text_bytes: record.text_bytes, extraction_provenance: record.extraction_provenance,
            extraction_quality: record.extraction_quality, extraction_error: record.extraction_error,
            quality_reason: record.quality_reason } : record.extraction_error ? { extraction_error: record.extraction_error } : {}),
          ...(record.experiment_key ? { experiment_key: record.experiment_key } : {}),
          ...(record.role ? { role: record.role } : {}),
          ...(record.aliases?.length ? { aliases: record.aliases } : {}),
        })),
        bodies: [...bodies].map(([content_hash, text]) => ({ content_hash, text })),
      });
    } catch (error) {
      if (job.status === 'running') {
        try {
          await this.transitionKnowledgeJob({
            project_id: project.project_id,
            job_id: job.job_id,
            status: 'failed',
            error: error instanceof Error ? error.message : String(error),
          });
        } catch (transitionError) {
          throw new AggregateError([error, transitionError], 'rebuild and job update failed');
        }
      }
      throw error;
    }
    const added = {
      code: searchable.filter((record) => record.kind === 'source').length,
      experiment: searchable.filter((record) => ['prereg', 'result'].includes(record.kind)).length,
      document: searchable.filter((record) => record.kind === 'report').length,
      config: searchable.filter((record) => record.kind === 'config').length,
      checkpoint: inventory.records.filter((record) => record.kind === 'checkpoint').length,
    };
    const summary = write.reused
      ? `Project: ${project.name} | Stored: no changes`
        : activeSnapshot
        ? `Project: ${project.name} | Stored: added ${write.added}, modified ${write.modified}, removed ${write.removed}`
        : `Project: ${project.name} | Stored: code ${added.code}, experiments ${added.experiment}, documents ${added.document}, configs ${added.config}, checkpoint metadata ${added.checkpoint}`;
    if (!write.reused) {
      await this.invalidateGraph(project.project_id, false);
    }
    if (job.status !== 'done') this.scheduleSourceIndex(job);
    return {
      project_id: project.project_id,
      snapshot_id: snapshotId,
      inventory_digest: inventory.digest,
      policy: 'structured',
      file_count: inventory.records.length,
      collection_count: snapshot.collection_count,
      searchable_file_count: searchable.length,
      unique_body_count: snapshot.unique_body_count,
      sensitive_file_count: snapshot.sensitive_file_count,
      unreadable_file_count: snapshot.unreadable_file_count,
      total_bytes: snapshot.total_bytes,
      ...(inventory.git ? { git: inventory.git } : {}),
      reused: write.reused,
      added_count: write.added,
      modified_count: write.modified,
      removed_count: write.removed,
      job_id: job.job_id,
      job_status: job.status,
      summary,
    };
  }
}
