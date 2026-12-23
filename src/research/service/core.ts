import { randomUUID } from 'node:crypto';
import { readJobHealth, writeJobHealth, type JobHealth } from '../jobHealth.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { VERSION } from '../../version.js';
import type { GraphArtifact, GraphProjection, ProjectRecord } from '../contracts.js';
import { embeddingContract, LocalEmbeddingModel, type EmbeddingProvider } from '../dense.js';
import { embeddedStorageEnvironment } from '../resources.js';
import { GitHubClient, type RepositoryClient } from '../github.js';
import { ResearchStore } from '../store.js';
import { type ResearchServiceOptions, type ResearchServiceStatus, type ResearchPassiveStatus, type ResearchStatusObservation } from './types.js';
import { cleanProjectId, cleanText } from './common.js';
import { QueryStates } from './queryRun.js';

let surrealRuntimeVersions: Pick<ResearchPassiveStatus['runtime'], 'surrealdb_node' | 'surrealdb_engine'> | undefined;

function readSurrealRuntimeVersions(): Pick<ResearchPassiveStatus['runtime'], 'surrealdb_node' | 'surrealdb_engine'> {
  if (surrealRuntimeVersions) return surrealRuntimeVersions;
  try {
    // The package may be installed next to this one, so every node_modules folder upwards is tried.
    const file = createRequire(import.meta.url).resolve.paths('@surrealdb/node')!
      .map(folder => join(folder, '@surrealdb/node/package.json')).find(path => existsSync(path))!;
    const pkg = JSON.parse(readFileSync(file, 'utf8')) as {
      version?: string;
      surreal?: string;
    };
    surrealRuntimeVersions = {
      surrealdb_node: pkg.version ?? null,
      surrealdb_engine: pkg.surreal ?? null,
    };
  } catch {
    surrealRuntimeVersions = { surrealdb_node: null, surrealdb_engine: null };
  }
  return surrealRuntimeVersions;
}

function slug(value: string): string {
  const normalized = value.trim().toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return normalized || `project-${randomUUID().slice(0, 8)}`;
}

// State, scheduling of background work, projects and job records.
export abstract class ServiceCore {
  protected readonly store: ResearchStore;
  private readonly planLocks = new Map<string, Promise<unknown>>();
  protected readonly graphCache = new Map<string, GraphProjection>();
  protected readonly graphArtifacts = new Map<string, GraphArtifact>();
  protected graphCacheBytes = 0;
  protected readonly backgroundJobs = new Set<Promise<unknown>>();
  private readonly waitingJobs = { urgent: [] as Array<() => Promise<void>>, bulk: [] as Array<() => Promise<void>> };
  private runningJobs = false;
  protected readonly captureIndexVersions = new Map<string, { requested: number; completed: number }>();
  protected readonly searchReads = new Map<string, Promise<unknown>>();
  protected readonly searchReadLease = new AsyncLocalStorage<{ closed: boolean; reads: Set<Promise<unknown>> }>();
  protected readonly scheduledJobIds = new Set<string>();
  protected readonly catalogBatches = new Map<string, Set<string>>();
  protected readonly graphTimers = new Map<string, ReturnType<typeof setTimeout>>();
  protected readonly embeddings: EmbeddingProvider;
  protected readonly fast: boolean;
  protected readonly repositoryClient: RepositoryClient;
  protected readonly repositoryJobs = new Set<string>();
  protected readonly queries = new QueryStates();
  protected drainRequested = false;
  private jobHealth?: JobHealth;
  // Scheduled index passes per project; the graph waits for them.
  protected readonly indexBacklog = new Map<string, number>();
  private activeBackgroundJobs = 0;
  protected recoveredDirtyProjects = false;
  protected state: 'disabled' | 'idle' | 'ready' | 'unavailable';

  constructor(protected readonly options: ResearchServiceOptions) {
    this.store = new ResearchStore(
      options.root,
      options.endpoint,
      options.queryTimeoutMs,
      options.vectorBackend ?? 'hnsw',
      options.databaseNamespace,
      options.databaseName,
      options.openTimeoutMs,
    );
    this.fast = (options.fastSearch ?? !/^(false|0|no|off)$/i.test(process.env.SURF_RESEARCH_FAST_SEARCH ?? '')) && this.store.embedded;
    this.store.documentVectorsOnly = this.fast;
    this.store.wordsInMemory = this.fast;
    this.embeddings = options.embeddingProvider ?? new LocalEmbeddingModel(
      options.vectorModel,
      undefined,
      undefined,
      { lowMemory: options.vectorLowMemory, threads: options.vectorThreads, batchSize: options.vectorBatchSize },
    );
    this.repositoryClient = options.repositoryClient ?? new GitHubClient();
    this.state = options.enabled ? 'idle' : 'disabled';
  }

  status(): ResearchServiceStatus {
    return {
      enabled: this.options.enabled,
      state: this.state,
      root: this.options.root,
      vector: this.embeddings.enabled() ? 'on' : 'off',
      external_sync: 'off',
      database_open: this.store.isOpen(),
      background_jobs: this.backgroundJobs.size,
      active_background_jobs: this.activeBackgroundJobs,
      queued_background_jobs: Math.max(0, this.backgroundJobs.size - this.activeBackgroundJobs),
      repository_jobs: this.repositoryJobs.size,
      scheduled_graph_jobs: this.graphTimers.size,
      drain_requested: this.drainRequested,
      graph_projection_cache: this.graphCache.size,
      graph_artifact_cache: this.graphArtifacts.size,
      graph_cache_bytes: this.graphCacheBytes,
    };
  }

  peekStatus(): ResearchStatusObservation {
    return this.passiveStatus();
  }

  passiveStatus(processClass: 'in_process' | 'research_broker' = 'in_process'): ResearchPassiveStatus {
    const memory = process.memoryUsage();
    const resources = process.resourceUsage();
    const remoteEndpoint = this.options.endpoint && /^(?:wss?|https?):\/\//i.test(this.options.endpoint)
      ? new URL(this.options.endpoint).origin
      : undefined;
    return {
      ...this.status(),
      passive: true,
      jobs: this.jobHealth ?? readJobHealth(this.options.root) ?? null,
      observed_at: new Date().toISOString(),
      process: {
        process_class: processClass,
        pid: process.pid,
        parent_pid: process.ppid,
        uptime_ms: Math.round(process.uptime() * 1_000),
        rss_bytes: memory.rss,
        peak_rss_bytes: Math.max(memory.rss, resources.maxRSS * 1024),
        private_bytes: null,
        heap_total_bytes: memory.heapTotal,
        heap_used_bytes: memory.heapUsed,
        external_bytes: memory.external,
        array_buffers_bytes: memory.arrayBuffers,
      },
      runtime: {
        google_surf_mcp: VERSION,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        ...readSurrealRuntimeVersions(),
      },
      capabilities: {
        persistent_store: remoteEndpoint ? 'surrealdb_remote' : 'surrealdb_rocksdb',
        ...(remoteEndpoint ? { remote_endpoint: remoteEndpoint } : {}),
        vector_index: this.options.vectorBackend ?? 'hnsw',
        vector_dimensions: this.embeddings.dimensions(),
        embedding_contract: embeddingContract(this.embeddings),
        ...(this.embeddings.diagnostics ? { embedding: this.embeddings.diagnostics() } : {}),
        ...(!remoteEndpoint ? { storage_cache_budgets: embeddedStorageEnvironment() } : {}),
        passive_health_opens_database: false,
      },
    };
  }

  async probe(): Promise<ReturnType<ServiceCore['status']>> {
    if (this.options.enabled) await this.ready();
    return this.status();
  }

  async requestDrain(): Promise<{ accepted: true; background_jobs: number; cancelled_graph_timers: number }> {
    this.drainRequested = true;
    const cancelledGraphTimers = this.graphTimers.size;
    for (const timer of this.graphTimers.values()) clearTimeout(timer);
    this.graphTimers.clear();
    return {
      accepted: true,
      background_jobs: this.backgroundJobs.size,
      cancelled_graph_timers: cancelledGraphTimers,
    };
  }

  async close(): Promise<void> {
    for (const timer of this.graphTimers.values()) clearTimeout(timer);
    this.graphTimers.clear();
    await this.waitForIdle();
    await this.healthWork;
    await this.store.close();
    await this.embeddings.dispose?.();
    this.recoveredDirtyProjects = false;
    this.graphCache.clear();
    this.graphArtifacts.clear();
    this.graphCacheBytes = 0;
    if (this.options.enabled) this.state = 'idle';
  }

  async waitForIdle(): Promise<void> {
    while (this.backgroundJobs.size) {
      await Promise.allSettled([...this.backgroundJobs]);
    }
  }

  protected async locked<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.planLocks.get(projectId) ?? Promise.resolve();
    const current = previous.then(operation, operation);
    this.planLocks.set(projectId, current);
    try {
      return await current;
    } finally {
      if (this.planLocks.get(projectId) === current) this.planLocks.delete(projectId);
    }
  }

  // Never fails its caller: the counts only inform `doctor`.
  // Closing waits for this, because it reads the database and writes a file.
  private healthWork: Promise<void> = Promise.resolve();
  protected refreshJobHealth(): Promise<void> {
    this.healthWork = this.healthWork.then(async () => {
      try {
        this.jobHealth = { observed_at: new Date().toISOString(), ...await this.store.jobHealth() };
        if (this.options.root) await writeJobHealth(this.options.root, this.jobHealth);
      } catch {}
    });
    return this.healthWork;
  }

  protected trackIndexBacklog(projectId: string, change: 1 | -1): void {
    this.indexBacklog.set(projectId, Math.max(0, (this.indexBacklog.get(projectId) ?? 0) + change));
  }

  private async runScheduled(operation: () => Promise<unknown>, whenDraining: () => Promise<unknown>): Promise<unknown> {
    await new Promise((resolve) => setTimeout(resolve, 100));
    while (!this.drainRequested && (this.queries.running || this.searchReads.size)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    this.activeBackgroundJobs++;
    // Work that has not started stays queued in the store; the next process resumes it.
    try { return await (this.drainRequested ? whenDraining() : operation()); }
    finally { this.activeBackgroundJobs--; }
  }

  // One job at a time, saved records and pages first.
  private async runWaitingJobs(): Promise<void> {
    if (this.runningJobs) return;
    this.runningJobs = true;
    try {
      for (let next; (next = this.waitingJobs.urgent.shift() ?? this.waitingJobs.bulk.shift());) await next();
    } finally { this.runningJobs = false; }
  }

  // Lets new records be indexed between two batches of a code embedding run, which can last hours.
  protected async runUrgentJobs(): Promise<void> {
    for (let next; !this.drainRequested && (next = this.waitingJobs.urgent.shift());) await next();
  }

  // `whenDraining` replaces an operation that has not started when a drain is requested.
  protected schedule(operation: () => Promise<unknown>, whenDraining: () => Promise<unknown> = async () => undefined, urgent = false): void {
    const job = new Promise<unknown>((resolve, reject) => {
      this.waitingJobs[urgent ? 'urgent' : 'bulk'].push(() => this.runScheduled(operation, whenDraining).then(resolve, reject));
    });
    void this.runWaitingJobs();
    this.backgroundJobs.add(job);
    const settled = () => {
      this.backgroundJobs.delete(job);
      if (!this.backgroundJobs.size) void this.refreshJobHealth();
    };
    void job.then(settled, settled);
  }

  async createProject(nameValue: string, projectIdValue?: string): Promise<ProjectRecord> {
    await this.ready();
    const name = cleanText(nameValue, 'name', 120);
    let projectId = cleanProjectId(projectIdValue ?? slug(name));
    if (!projectIdValue && await this.store.getProject(projectId)) {
      projectId = `${projectId}-${randomUUID().slice(0, 6)}`;
    }
    if (await this.store.getProject(projectId)) throw new Error(`project already exists: ${projectId}`);
    const now = new Date().toISOString();
    return await this.store.putProject({
      project_id: projectId,
      name,
      status: 'active',
      created_at: now,
      updated_at: now,
      graph_dirty_at: now,
    });
  }

  async ensureProject(projectIdValue?: string): Promise<ProjectRecord> {
    await this.ready();
    const projectId = cleanProjectId(projectIdValue ?? 'inbox');
    const existing = await this.store.getProject(projectId);
    if (existing?.status === 'forgotten') throw new Error(`project forgotten: ${projectId}`);
    if (existing) return existing;
    if (projectId !== 'inbox') throw new Error(`project not found: ${projectId}`);
    const now = new Date().toISOString();
    return await this.store.putProject({
      project_id: 'inbox',
      name: 'Inbox',
      status: 'active',
      created_at: now,
      updated_at: now,
      graph_dirty_at: now,
    });
  }

  async listProjects(): Promise<ProjectRecord[]> {
    await this.ready();
    return await this.store.listProjects();
  }

  maintenanceStore(): ResearchStore {
    return this.store;
  }

  // Opens the database and, the first time, continues unfinished work. The top layer has it, because that work is in all layers.
  protected abstract ready(): Promise<void>;

  protected abstract buildSearchFiles(projectId: string): Promise<void>;

  private readonly outdatedSearchFiles = new Set<string>();

  // Builds the search indexes of a changed project in the background, so that the next question does not wait for them.
  protected scheduleSearchFiles(projectId: string): void {
    if (!this.fast || this.outdatedSearchFiles.has(projectId)) return;
    this.outdatedSearchFiles.add(projectId);
    this.schedule(async () => {
      this.outdatedSearchFiles.delete(projectId);
      if ((await this.store.getProject(projectId))?.status !== 'forgotten') await this.buildSearchFiles(projectId);
    }, async () => { this.outdatedSearchFiles.delete(projectId); });
  }
}
