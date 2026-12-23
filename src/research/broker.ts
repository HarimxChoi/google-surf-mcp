import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { ResearchService, type ResearchPassiveStatus, type ResearchServiceOptions,
  type ResearchStatusObservation } from './service.js';
import { DEFAULT_RESEARCH_QUERY_TIMEOUT_MS } from './limits.js';
import { queryResponseDeadlineMs, ResearchQueryInterrupted } from './queryControl.js';
import { currentOwner } from './brokerOwner.js';
import { embeddedStorageEnvironment } from './resources.js';

export const RESEARCH_BROKER_PROTOCOL = 1;

export function researchBrokerTimeoutMs(method: string, args: unknown[]): number {
  if (['exportVisualization', 'indexProject', 'rebuildDerivedState'].includes(method)) return 60 * 60_000;
  const deadline = method === 'searchBatch' && typeof args[10] === 'number'
    ? queryResponseDeadlineMs(args[10]) : undefined;
  // Keep the transport/queue allowance separate from the service execution deadline.
  return 5 * 60_000 + (deadline ?? 0);
}

export const RESEARCH_BROKER_METHODS = new Set([
  'aggregateAssertions',
  'capture',
  'correctAssertion',
  'createPlan',
  'createProject',
  'exportVisualization',
  'finishExperiment',
  'forgetAssertion',
  'forgetProject',
  'getAssertion',
  'getCatalogRecord',
  'getCatalogRecords',
  'readProjectEvidence',
  'resolveLiteralAnswer',
  'getEntity',
  'getProject',
  'getProjectSummary',
  'catalogDiff',
  'catalogTimeline',
  'exportCatalogSnapshot',
  'importCatalogSnapshot',
  'indexProject',
  'linkEntity',
  'listProjects',
  'materializeCurrentView',
  'jobStatus',
  'jobSources',
  'startProjectOperation',
  'importRecords',
  'previewProjectImport',
  'projectReadiness',
  'resumeJob',
  'requeueJobs',
  'cancelJob',
  'cancelQuery',
  'mergeEntities',
  'passiveStatus',
  'prepareRepositoryResults',
  'probe',
  'previewForgetAssertion',
  'previewForgetProject',
  'rebuildDerivedState',
  'recordDecision',
  'recordAssertion',
  'recordKnowledge',
  'recordOntologyTerm',
  'recordSessionIntent',
  'requestDrain',
  'rerankCandidates',
  'researchSearchContext',
  'storedPage',
  'restoreAssertion',
  'restoreProject',
  'search',
  'searchBatch',
  'searchGrouped',
  'searchFamilies',
  'searchStored',
  'splitEntity',
  'startExperiment',
  'projectContext',
  'queryStatus',
  'updateProjectContext',
  'updateProjectProfile',
  'verifyCatalogRecord',
  'waitForJob',
  'writeCatalogRecord',
]);

export const RESEARCH_BROKER_READ_METHODS = new Set([
  'projectReadiness',
  'previewProjectImport',
  'jobSources',
  'aggregateAssertions',
  'getAssertion',
  'getCatalogRecord',
  'getCatalogRecords',
  'readProjectEvidence',
  'resolveLiteralAnswer',
  'getEntity',
  'getProject',
  'getProjectSummary',
  'catalogDiff',
  'catalogTimeline',
  'linkEntity',
  'listProjects',
  'jobStatus',
  'queryStatus',
  'passiveStatus',
  'probe',
  'rerankCandidates',
  'researchSearchContext',
  'storedPage',
  'search',
  'searchBatch',
  'searchGrouped',
  'searchFamilies',
  'searchStored',
  'projectContext',
  'verifyCatalogRecord',
  'waitForJob',
]);

export const RESEARCH_BROKER_CONTROL_METHODS = new Set(['cancelJob', 'cancelQuery']);

export interface ResearchBrokerConfig {
  enabled: boolean;
  root: string;
  endpoint?: string;
  databaseNamespace?: string;
  databaseName?: string;
  vectorModel?: string;
  vectorLowMemory?: boolean;
  vectorThreads?: number;
  vectorBatchSize?: number;
  storageEnvironment?: Record<string, string>;
  vectorBackend?: 'hnsw' | 'exhaustive' | 'compact';
  fastSearch?: boolean;
  repositoryAuto?: boolean;
  repositoryMaxSourceBytes?: number;
  repositoryMaxSourceFiles?: number;
  idleMs: number;
  readConcurrency: number;
  queryTimeoutMs: number;
  openTimeoutMs?: number;
  graphCacheMaxBytes?: number;
  workerSoftMemoryBytes?: number;
  autoCompact?: boolean;
  autoCompactMinBytes?: number;
  autoCompactIdleMs?: number;
}

interface BrokerRequest {
  protocol: number;
  configHash: string;
  token: string;
  id: string;
  method: string;
  args: unknown[];
}

const BROKER_UNDEFINED = '__google_surf_broker_undefined__';

export function encodeResearchBrokerArgs(args: unknown[]): unknown[] {
  return args.map((value) => value === undefined ? { [BROKER_UNDEFINED]: true } : value);
}

export function decodeResearchBrokerArgs(args: unknown[]): unknown[] {
  return args.map((value) => (
    value && typeof value === 'object'
      && Object.keys(value as Record<string, unknown>).length === 1
      && (value as Record<string, unknown>)[BROKER_UNDEFINED] === true
      ? undefined
      : value
  ));
}

interface BrokerResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  stopping?: boolean;
  query_error?: { reason: string; request_id?: string; phase?: string };
  status?: ReturnType<ResearchService['status']>;
}

// The worker went away. `executed` is false when it certainly did not run the request.
class BrokerGone extends Error {
  constructor(message: string, readonly executed: boolean) { super(message); }
}

interface PendingCall {
  sent?: boolean;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

export interface ResearchBrokerClientOptions {
  idleMs?: number;
  readConcurrency?: number;
  processPath?: string;
  workerSoftMemoryBytes?: number;
  // Off unless the caller asks for it.
  autoCompact?: boolean;
  autoCompactMinBytes?: number;
  autoCompactIdleMs?: number;
}

function stableConfig(config: ResearchBrokerConfig): ResearchBrokerConfig {
  return { ...config, root: resolve(config.root) };
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return !!value && typeof value === 'object'
    && 'aborted' in value && typeof (value as AbortSignal).addEventListener === 'function';
}

export function researchBrokerConfigHash(config: ResearchBrokerConfig): string {
  const stable = stableConfig(config);
  return createHash('sha256').update(JSON.stringify({
    enabled: stable.enabled,
    root: stable.root,
    endpoint: stable.endpoint ?? '',
    databaseNamespace: stable.databaseNamespace ?? 'google_surf',
    databaseName: stable.databaseName ?? 'research',
    vectorModel: stable.vectorModel ?? '',
    vectorBackend: stable.vectorBackend ?? 'hnsw',
    fastSearch: stable.fastSearch !== false,
  })).digest('hex');
}

function rootHash(root: string): string {
  const normalized = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root);
  return createHash('sha256').update(normalized).digest('hex').slice(0, 20);
}

export function researchBrokerEndpoint(root: string): string {
  const name = `google-surf-research-${rootHash(root)}`;
  if (process.platform === 'win32') return `\\\\.\\pipe\\${name}`;
  if (process.platform === 'linux') return `\0${name}`;
  return resolve(tmpdir(), `${name}.sock`);
}

export function researchBrokerDirectory(root: string): string {
  return resolve(root, 'broker');
}

export function researchBrokerTokenPath(root: string): string {
  return resolve(researchBrokerDirectory(root), 'token');
}

async function brokerToken(root: string): Promise<string> {
  const directory = researchBrokerDirectory(root);
  const path = researchBrokerTokenPath(root);
  await mkdir(directory, { recursive: true });
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const existing = (await readFile(path, 'utf8')).trim();
      if (/^[a-f0-9]{64}$/.test(existing)) return existing;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      const value = randomBytes(32).toString('hex');
      await writeFile(path, value, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error('research broker token is unavailable');
}

function defaultBrokerProcessPath(): string {
  const sibling = fileURLToPath(new URL('./brokerProcess.js', import.meta.url));
  if (existsSync(sibling)) return sibling;
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../build/research/brokerProcess.js');
}

export function connectSocket(endpoint: string, timeoutMs: number): Promise<Socket> {
  return new Promise((resolveSocket, reject) => {
    const socket = createConnection(endpoint);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('research broker connection timed out'));
    }, timeoutMs);
    const connected = () => {
      clearTimeout(timer);
      socket.off('error', failed);
      resolveSocket(socket);
    };
    const failed = (error: Error) => {
      clearTimeout(timer);
      socket.off('connect', connected);
      socket.destroy();
      reject(error);
    };
    socket.once('connect', connected);
    socket.once('error', failed);
  });
}

class ResearchBrokerClient {
  private socket?: Socket;
  private connecting?: Promise<void>;
  private buffer = '';
  private readonly pending = new Map<string, PendingCall>();
  private currentStatus: ReturnType<ResearchService['status']>;
  private lastStatusObservedAt: string | null = null;
  private closed = false;

  constructor(
    private readonly config: ResearchBrokerConfig,
    private readonly processPath: string,
  ) {
    this.currentStatus = {
      enabled: config.enabled,
      state: 'broker_disconnected',
      root: config.root,
      vector: config.vectorModel === '' ? 'off' : 'on',
      external_sync: 'off',
      database_open: false,
      background_jobs: 0,
      active_background_jobs: 0,
      queued_background_jobs: 0,
      repository_jobs: 0,
      scheduled_graph_jobs: 0,
      drain_requested: false,
      graph_projection_cache: 0,
      graph_artifact_cache: 0,
      graph_cache_bytes: 0,
    };
  }

  status(): ReturnType<ResearchService['status']> {
    return this.currentStatus;
  }

  async peekStatus(): Promise<ResearchStatusObservation> {
    if (this.closed) throw new Error('research broker client closed');
    let observationError: string | undefined;
    if ((!this.socket || this.socket.destroyed) && !this.connecting) {
      try {
        const socket = await connectSocket(researchBrokerEndpoint(this.config.root), 250);
        if (this.closed || this.connecting || (this.socket && !this.socket.destroyed)) socket.destroy();
        else this.attach(socket);
      } catch {}
    }
    if (this.socket && !this.socket.destroyed) {
      try { return await this.call('passiveStatus', [], undefined, false) as ResearchPassiveStatus; }
      catch (error) { observationError = (error instanceof Error ? error.message : String(error)).slice(0, 200); }
    }
    return { ...this.currentStatus, passive: true, observed_at: new Date().toISOString(),
      cached_status: true, broker_observation: 'not_connected',
      last_status_observed_at: this.lastStatusObservedAt,
      capabilities: { passive_health_opens_database: false },
      ...(observationError ? { observation_error: observationError } : {}) };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.socket?.destroy();
    this.socket = undefined;
    this.rejectPending(new Error('research broker client closed'));
    this.currentStatus = { ...this.currentStatus, state: 'broker_disconnected' };
  }

  // A worker that is not used stops by itself. A request that meets it at that moment goes to the next worker.
  async call(method: string, args: unknown[], signal?: AbortSignal, startIfNeeded = true): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.send(method, args, signal, startIfNeeded); } catch (error) {
        const again = error instanceof BrokerGone && (!error.executed || RESEARCH_BROKER_READ_METHODS.has(method));
        if (!again || !startIfNeeded || attempt >= 2 || this.closed || signal?.aborted) throw error;
      }
    }
  }

  private async send(method: string, args: unknown[], signal: AbortSignal | undefined, startIfNeeded: boolean): Promise<unknown> {
    if (!RESEARCH_BROKER_METHODS.has(method)) throw new Error(`unsupported research broker method: ${method}`);
    if (signal?.aborted) throw new Error('research search cancelled');
    const token = startIfNeeded ? await brokerToken(this.config.root)
      : (await readFile(researchBrokerTokenPath(this.config.root), 'utf8')).trim();
    if (startIfNeeded) await this.ensureConnected();
    const socket = this.socket;
    if (!socket || socket.destroyed) throw new BrokerGone('research broker disconnected', false);
    const id = randomUUID();
    const request: BrokerRequest = {
      protocol: RESEARCH_BROKER_PROTOCOL,
      configHash: researchBrokerConfigHash(this.config),
      token,
      id,
      method,
      args: encodeResearchBrokerArgs(args),
    };
    const timeoutMs = startIfNeeded ? researchBrokerTimeoutMs(method, args) : 1_000;
    return await new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        pending.cleanup?.();
        this.cancel(id, token);
        pending.reject(new Error(`research broker method timed out: ${method}`));
      }, timeoutMs);
      const aborted = () => {
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.cleanup?.();
        this.cancel(id, token);
        pending.reject(new Error('research search cancelled'));
      };
      this.pending.set(id, {
        resolve: resolveCall,
        reject,
        timer,
        ...(signal ? { cleanup: () => signal.removeEventListener('abort', aborted) } : {}),
      });
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted();
      if (!this.pending.has(id)) return;
      socket.write(`${JSON.stringify(request)}\n`, (error) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        if (!error) { pending.sent = true; return; }
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.cleanup?.();
        pending.reject(new BrokerGone(error.message, false));
      });
    });
  }

  private cancel(requestId: string, token: string): void {
    const socket = this.socket;
    if (!socket || socket.destroyed) return;
    const request: BrokerRequest = {
      protocol: RESEARCH_BROKER_PROTOCOL,
      configHash: researchBrokerConfigHash(this.config),
      token,
      id: randomUUID(),
      method: '$cancel',
      args: [requestId],
    };
    socket.write(`${JSON.stringify(request)}\n`);
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed) throw new Error('research broker client closed');
    if (this.socket && !this.socket.destroyed) return;
    if (!this.connecting) {
      this.connecting = this.connectOrStart().finally(() => {
        this.connecting = undefined;
      });
    }
    await this.connecting;
  }

  private async connectOrStart(): Promise<void> {
    const endpoint = researchBrokerEndpoint(this.config.root);
    try {
      this.attach(await connectSocket(endpoint, 250));
      return;
    } catch {}
    this.spawnBroker();
    let lastError: unknown;
    for (let attempt = 0; attempt < 100; attempt++) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      try {
        this.attach(await connectSocket(endpoint, 250));
        return;
      } catch (error) {
        lastError = error;
      }
    }
    if ((await currentOwner(this.config.root))?.task === 'compact') {
      throw new Error('the project database is being compacted, which takes a few minutes; try again later. Live web search works meanwhile');
    }
    throw new Error(`research broker did not start: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }

  private spawnBroker(): void {
    const encoded = Buffer.from(JSON.stringify(this.config)).toString('base64url');
    const child = spawn(process.execPath, [this.processPath], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        SURF_PROCESS_CLASS: 'research-broker',
        SURF_PARENT_PID: String(process.pid),
        SURF_RESEARCH_BROKER_CONFIG: encoded,
      },
    });
    child.once('error', () => {});
    child.unref();
  }

  private attach(socket: Socket): void {
    this.socket = socket;
    this.buffer = '';
    this.closed = false;
    this.currentStatus = { ...this.currentStatus, state: 'broker_connected' };
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => this.read(chunk));
    socket.on('error', (error) => this.disconnected(socket, error));
    socket.on('close', () => this.disconnected(socket, new Error('research broker disconnected')));
  }

  private read(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    if (this.buffer.length > 64 * 1024 * 1024) {
      this.socket?.destroy(new Error('research broker response exceeded 64 MiB'));
      return;
    }
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let response: BrokerResponse;
      try {
        response = JSON.parse(line) as BrokerResponse;
      } catch {
        this.socket?.destroy(new Error('invalid research broker response'));
        return;
      }
      if (response.status) {
        this.currentStatus = response.status;
        this.lastStatusObservedAt = new Date().toISOString();
      }
      const pending = this.pending.get(response.id);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.pending.delete(response.id);
      pending.cleanup?.();
      if (response.ok) pending.resolve(response.result);
      else if (response.stopping) {
        this.socket?.destroy();
        this.socket = undefined;
        pending.reject(new BrokerGone(response.error!, false));
      }
      else pending.reject(response.query_error
        ? new ResearchQueryInterrupted(response.query_error.reason, response.query_error.request_id, response.query_error.phase)
        : new Error(response.error ?? 'research broker request failed'));
    }
  }

  private disconnected(socket: Socket, error: Error): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.currentStatus = { ...this.currentStatus, state: 'broker_disconnected' };
    this.rejectPending(error, true);
  }

  private rejectPending(error: Error, gone = false): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.cleanup?.();
      pending.reject(gone ? new BrokerGone(error.message, Boolean(pending.sent)) : error);
    }
    this.pending.clear();
  }
}

export function createSharedResearchService(
  options: ResearchServiceOptions,
  clientOptions: ResearchBrokerClientOptions = {},
): ResearchService {
  if (!options.enabled || options.embeddingProvider || options.repositoryClient) {
    return new ResearchService(options);
  }
  const config: ResearchBrokerConfig = stableConfig({
    enabled: options.enabled,
    root: options.root,
    endpoint: options.endpoint,
    databaseNamespace: options.databaseNamespace,
    databaseName: options.databaseName,
    vectorModel: options.vectorModel,
    vectorLowMemory: options.vectorLowMemory,
    vectorThreads: options.vectorThreads,
    vectorBatchSize: options.vectorBatchSize,
    storageEnvironment: embeddedStorageEnvironment(),
    vectorBackend: options.vectorBackend,
    fastSearch: options.fastSearch,
    repositoryAuto: options.repositoryAuto,
    repositoryMaxSourceBytes: options.repositoryMaxSourceBytes,
    repositoryMaxSourceFiles: options.repositoryMaxSourceFiles,
    graphCacheMaxBytes: options.graphCacheMaxBytes,
    queryTimeoutMs: options.queryTimeoutMs ?? DEFAULT_RESEARCH_QUERY_TIMEOUT_MS,
    openTimeoutMs: options.openTimeoutMs,
    idleMs: clientOptions.idleMs ?? 60_000,
    readConcurrency: clientOptions.readConcurrency ?? 4,
    workerSoftMemoryBytes: clientOptions.workerSoftMemoryBytes,
    autoCompact: clientOptions.autoCompact === true,
    autoCompactMinBytes: clientOptions.autoCompactMinBytes,
    autoCompactIdleMs: clientOptions.autoCompactIdleMs,
  });
  const client = new ResearchBrokerClient(config, clientOptions.processPath ?? defaultBrokerProcessPath());
  const target = {
    status: () => client.status(),
    peekStatus: async () => await client.peekStatus(),
    close: async () => await client.close(),
  };
  return new Proxy(target as unknown as ResearchService, {
    get(value, property, receiver) {
      if (Reflect.has(value as object, property)) return Reflect.get(value as object, property, receiver);
      if (typeof property !== 'string' || !RESEARCH_BROKER_METHODS.has(property)) return undefined;
      return async (...args: unknown[]) => {
        const forwarded = [...args];
        const signalIndex = forwarded.findIndex(isAbortSignal);
        const signal = signalIndex >= 0 ? forwarded[signalIndex] as AbortSignal : undefined;
        if (signalIndex >= 0) forwarded[signalIndex] = undefined;
        return await client.call(property, forwarded, signal);
      };
    },
  });
}
