import { spawn } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RESEARCH_BROKER_CONTROL_METHODS,
  RESEARCH_BROKER_METHODS,
  RESEARCH_BROKER_PROTOCOL,
  RESEARCH_BROKER_READ_METHODS,
  connectSocket,
  decodeResearchBrokerArgs,
  researchBrokerConfigHash,
  researchBrokerEndpoint,
  researchBrokerTokenPath,
  type ResearchBrokerConfig,
} from './broker.js';
import { AUTO_COMPACT_IDLE_MS, autoCompactDue } from './autoCompact.js';
import { acquireOwner, currentOwner, releaseOwner, yieldRequestPath } from './brokerOwner.js';
import { ResearchService } from './service.js';
import { ResearchQueryInterrupted } from './queryControl.js';
import { embeddedStorageEnvironment } from './resources.js';
import { completeSwap } from './storeCompact.js';
import {
  MAX_RESEARCH_QUERY_TIMEOUT_MS,
  MIN_RESEARCH_QUERY_TIMEOUT_MS,
} from './limits.js';

interface BrokerRequest {
  protocol: number;
  configHash: string;
  token: string;
  id: string;
  method: string;
  args: unknown[];
}

function parseConfig(): ResearchBrokerConfig {
  const encoded = process.env.SURF_RESEARCH_BROKER_CONFIG;
  delete process.env.SURF_RESEARCH_BROKER_CONFIG;
  if (!encoded) throw new Error('SURF_RESEARCH_BROKER_CONFIG required');
  const value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as ResearchBrokerConfig;
  if (!value.enabled || !value.root || !Number.isFinite(value.idleMs)
    || !Number.isFinite(value.readConcurrency)
    || !Number.isFinite(value.queryTimeoutMs)) throw new Error('invalid research broker config');
  return {
    ...value,
    root: resolve(value.root),
    idleMs: Math.max(100, value.idleMs),
    readConcurrency: Math.min(16, Math.max(1, Math.floor(value.readConcurrency))),
    queryTimeoutMs: Math.min(
      MAX_RESEARCH_QUERY_TIMEOUT_MS,
      Math.max(MIN_RESEARCH_QUERY_TIMEOUT_MS, Math.floor(value.queryTimeoutMs)),
    ),
  };
}

const config = parseConfig();
if (config.storageEnvironment) Object.assign(process.env, embeddedStorageEnvironment(config.storageEnvironment));
process.title = 'google-surf-research-broker';
let acquiredOwnership = await acquireOwner(config.root);
if (!acquiredOwnership) {
  const owner = await currentOwner(config.root);
  if (owner?.task === 'compact' && owner.yields) await writeFile(yieldRequestPath(config.root), '');
  // The owner makes room, or is a worker that is about to end. One that answers is in service, and this process is not needed.
  for (let n = 0; n < 90 && !acquiredOwnership && (owner?.task !== 'compact' || owner.yields); n++) {
    const answers = await connectSocket(researchBrokerEndpoint(config.root), 250).then(socket => { socket.destroy(); return true; }, () => false);
    if (answers) break;
    await new Promise(done => setTimeout(done, 100));
    acquiredOwnership = await acquireOwner(config.root);
  }
}
if (!acquiredOwnership) process.exit(0);
const ownership = acquiredOwnership!;
// Before anything can open the store.
await completeSwap(config.root);

const token = (await readFile(researchBrokerTokenPath(config.root), 'utf8')).trim();
const configHash = researchBrokerConfigHash(config);
const service = new ResearchService(config);
const endpoint = researchBrokerEndpoint(config.root);
const clients = new Set<Socket>();
const coalescedReads = new Set([
  'aggregateAssertions',
  'getAssertion', 'getCatalogRecord', 'getCatalogRecords', 'readProjectEvidence', 'getEntity', 'getProject',
  'getProjectSummary', 'jobStatus', 'linkEntity', 'listProjects', 'projectContext',
  'passiveStatus', 'probe', 'search', 'searchBatch', 'searchGrouped', 'searchFamilies', 'searchStored',
]);
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let idleDeadline: number | undefined;
const compactIdleMs = config.autoCompactIdleMs ?? AUTO_COMPACT_IDLE_MS;
let writeTail: Promise<unknown> = Promise.resolve();
let activeReads = 0;
const readWaiters: Array<() => void> = [];
const readInflight = new Map<string, {
  promise: Promise<unknown>;
  controller: AbortController;
  subscribers: Set<string>;
}>();
const requestControllers = new Map<string, {
  controller: AbortController;
  socket: Socket;
  read: boolean;
  coalesced: boolean;
  coalescedKey?: string;
}>();
let stopping = false;
let compactDue = await autoCompactDue(config).catch(() => undefined) !== undefined;
let lastRequestAt = Date.now();
let activeRequests = 0;
let acceptedRequests = 0;
let completedRequests = 0;
let coalescedReadHits = 0;
let activeWrites = 0;
let queuedWrites = 0;
let lastCompletedWorkAt: string | undefined;

if (process.platform !== 'win32' && process.platform !== 'linux') {
  await rm(endpoint, { force: true });
}

function response(socket: Socket, value: Record<string, unknown>): void {
  socket.write(`${JSON.stringify(value)}\n`);
}

function invocationArgs(request: BrokerRequest, signal: AbortSignal): unknown[] {
  const args = [...request.args];
  const setSignal = (index: number): unknown[] => {
    while (args.length <= index) args.push(undefined);
    args[index] = signal;
    return args;
  };
  if (request.method === 'search') {
    return setSignal(4);
  }
  if (request.method === 'searchBatch' || request.method === 'searchStored') {
    return setSignal(5);
  }
  if (request.method === 'searchGrouped') {
    return setSignal(3);
  }
  if (request.method === 'searchFamilies') {
    while (args.length < 6) args.push(undefined);
    if (args[5] === undefined) args[5] = true;
    return setSignal(6);
  }
  if (request.method === 'rerankCandidates') {
    return setSignal(4);
  }
  return args;
}

async function invoke(request: BrokerRequest, signal: AbortSignal): Promise<unknown> {
  if (request.method === 'passiveStatus') {
    const status = service.status();
    const foreground = {
      active_requests: Math.max(0, activeRequests - 1),
      active_reads: activeReads,
      active_writes: activeWrites,
      queued_reads: readWaiters.length,
      queued_writes: queuedWrites,
    };
    const background = {
      background_jobs: status.background_jobs,
      repository_jobs: status.repository_jobs,
      scheduled_graph_jobs: status.scheduled_graph_jobs,
    };
    const recycleBlockers = [
      ...Object.entries(foreground).filter(([, count]) => count > 0).map(([name]) => name),
      ...Object.entries(background).filter(([, count]) => count > 0).map(([name]) => name),
    ];
    const resourcePressure = Boolean(
      config.workerSoftMemoryBytes && process.memoryUsage().rss >= config.workerSoftMemoryBytes
    );
    return {
      ...service.passiveStatus('research_broker'),
      broker: {
        lifecycle: stopping ? 'draining' : 'ready',
        connected_clients: clients.size,
        accepted_requests: acceptedRequests,
        completed_requests: completedRequests,
        coalesced_read_hits: coalescedReadHits,
        ...foreground,
        last_completed_work_at: lastCompletedWorkAt ?? null,
        idle_ms: config.idleMs,
        read_concurrency: config.readConcurrency,
        query_timeout_ms: config.queryTimeoutMs,
        worker_soft_memory_bytes: config.workerSoftMemoryBytes ?? null,
        resource_pressure: resourcePressure,
        recycle_eligible: recycleBlockers.length === 0,
        recycle_blockers: recycleBlockers,
        recycle_trigger: resourcePressure ? 'memory_pressure' : 'idle_timeout',
        background_ownership: {
          ...background,
          checkpoint_drain_requested: status.drain_requested,
        },
      },
    };
  }
  const method = (service as unknown as Record<string, (...args: unknown[]) => unknown>)[request.method];
  if (typeof method !== 'function') throw new Error(`unsupported research broker method: ${request.method}`);
  const operation = async (operationSignal = signal) => (
    await method.apply(service, invocationArgs(request, operationSignal))
  );
  if (RESEARCH_BROKER_CONTROL_METHODS.has(request.method)) return await operation();
  if (RESEARCH_BROKER_READ_METHODS.has(request.method)) {
    const key = coalescedReads.has(request.method)
      ? `${request.method}\0${JSON.stringify(request.args)}`
      : request.id;
    const existing = readInflight.get(key);
    if (existing) {
      coalescedReadHits++;
      existing.subscribers.add(request.id);
      const pending = requestControllers.get(request.id);
      if (pending) pending.coalescedKey = key;
      return await existing.promise;
    }
    const sharedController = new AbortController();
    const current = (async () => {
      if (activeReads >= config.readConcurrency) {
        await new Promise<void>((resolveSlot) => readWaiters.push(resolveSlot));
      }
      activeReads++;
      return await service.withSearchReadLease(
        () => operation(coalescedReads.has(request.method) ? sharedController.signal : signal),
        () => {
          activeReads--;
          readWaiters.shift()?.();
          scheduleIdle();
        },
      );
    })();
    const shared = {
      promise: current,
      controller: sharedController,
      subscribers: new Set([request.id]),
    };
    readInflight.set(key, shared);
    const pending = requestControllers.get(request.id);
    if (pending && coalescedReads.has(request.method)) pending.coalescedKey = key;
    try {
      return await current;
    } finally {
      if (readInflight.get(key) === shared) readInflight.delete(key);
    }
  }
  queuedWrites++;
  const writeOperation = async () => {
    queuedWrites--;
    activeWrites++;
    try {
      return await operation();
    } finally {
      activeWrites--;
    }
  };
  const current = writeTail.then(writeOperation, writeOperation);
  writeTail = current.then(() => undefined, () => undefined);
  return await current;
}

async function handle(socket: Socket, line: string): Promise<void> {
  let request: BrokerRequest | undefined;
  let controller: AbortController | undefined;
  let accepted = false;
  activeRequests++;
  try {
    request = JSON.parse(line) as BrokerRequest;
    if (request.protocol !== RESEARCH_BROKER_PROTOCOL) throw new Error('research broker protocol mismatch');
    if (request.configHash !== configHash) throw new Error('research broker configuration mismatch');
    if (request.token !== token) throw new Error('research broker authentication failed');
    if (!request.id || !Array.isArray(request.args)) {
      throw new Error('invalid research broker request');
    }
    request.args = decodeResearchBrokerArgs(request.args);
    if (request.method === '$cancel') {
      const target = typeof request.args[0] === 'string' ? request.args[0] : '';
      const pending = requestControllers.get(target);
      if (pending?.read && pending.coalescedKey) {
        const shared = readInflight.get(pending.coalescedKey);
        shared?.subscribers.delete(target);
        if (shared && shared.subscribers.size === 0) shared.controller.abort();
      } else if (pending?.read) pending.controller.abort();
      response(socket, { id: request.id, ok: true });
      return;
    }
    if (!RESEARCH_BROKER_METHODS.has(request.method)) throw new Error('invalid research broker request');
    if (stopping) {
      response(socket, { id: request.id, ok: false, stopping: true, error: 'research broker is stopping' });
      return;
    }
    acceptedRequests++;
    accepted = true;
    if (request.method !== 'passiveStatus') lastRequestAt = Date.now();
    if (request.method === 'requestDrain') compactDue = false;
    controller = new AbortController();
    requestControllers.set(request.id, {
      controller,
      socket,
      read: RESEARCH_BROKER_READ_METHODS.has(request.method),
      coalesced: coalescedReads.has(request.method),
    });
    const result = await invoke(request, controller.signal);
    response(socket, { id: request.id, ok: true, result, status: service.status() });
    if (request.method === 'requestDrain') setTimeout(() => void stop(), 25).unref();
  } catch (error) {
    response(socket, {
      id: request?.id ?? '',
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof ResearchQueryInterrupted ? {
        query_error: { reason: error.reason, request_id: error.request_id, phase: error.phase },
      } : {}),
      status: service.status(),
    });
  } finally {
    if (request?.id) {
      const pending = requestControllers.get(request.id);
      if (pending?.coalescedKey) readInflight.get(pending.coalescedKey)?.subscribers.delete(request.id);
    }
    if (request?.id && controller) requestControllers.delete(request.id);
    if (accepted) completedRequests++;
    if (accepted && request?.method !== 'passiveStatus') {
      lastCompletedWorkAt = new Date().toISOString();
    }
    activeRequests--;
    scheduleIdle(accepted && request?.method !== 'passiveStatus');
  }
}

function scheduleIdle(workCompleted = false): void {
  if (workCompleted) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    idleDeadline = undefined;
  }
  if (activeRequests || activeReads || activeWrites || queuedWrites || readWaiters.length || stopping) return;
  const underPressure = Boolean(
    config.workerSoftMemoryBytes && process.memoryUsage.rss() >= config.workerSoftMemoryBytes
  );
  const status = service.status();
  if (underPressure && !status.drain_requested
    && (status.background_jobs || status.scheduled_graph_jobs)) {
    void service.requestDrain();
  }
  // A drain is never taken back, so a drained worker only finishes its requests and then makes room for a new one.
  const deadline = Date.now() + (underPressure || service.status().drain_requested ? 100 : config.idleMs);
  if (idleTimer && idleDeadline! <= deadline) return;
  clearTimeout(idleTimer);
  idleDeadline = deadline;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    idleDeadline = undefined;
    const status = service.status();
    if (activeRequests || activeReads || activeWrites || queuedWrites || readWaiters.length
      || status.background_jobs || status.repository_jobs || status.scheduled_graph_jobs) {
      scheduleIdle();
      return;
    }
    void stop(compactDue);
  }, Math.max(0, deadline - Date.now()));
  idleTimer.unref();
}

// Runs after this process, because the engine keeps the files of the store until its process ends. It waits for the rest of the idle time.
function startCompact(): void {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./autoCompactProcess.js', import.meta.url))], {
    detached: true, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, SURF_PROCESS_CLASS: 'research-compact', SURF_PARENT_PID: String(process.pid),
      SURF_COMPACT_NOT_BEFORE: String(lastRequestAt + compactIdleMs),
      SURF_RESEARCH_BROKER_CONFIG: Buffer.from(JSON.stringify(config)).toString('base64url') },
  });
  child.once('error', () => {});
  child.unref();
}

async function stop(compact = false): Promise<void> {
  if (stopping) return;
  stopping = true;
  // Native shutdown must not leave a live owner after its listener has closed.
  const deadline = setTimeout(() => {
    process.stderr.write('[google-surf-mcp] research broker shutdown exceeded 10s; exiting for stale-owner recovery\n');
    process.exit(1);
  }, 10_000);
  deadline.unref();
  clearTimeout(idleTimer);
  clearInterval(memoryTimer);
  try {
    // Requests that are already on their way get an answer, so that their client can send them to the next worker.
    const closed = new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await new Promise(done => setTimeout(done, 50));
    for (const client of clients) client.destroy();
    await closed;
    await service.close();
    if (process.platform !== 'win32' && process.platform !== 'linux') await rm(endpoint, { force: true });
    await releaseOwner(ownership.directory, ownership.owner);
    if (compact) startCompact();
    clearTimeout(deadline);
    process.exit(0);
  } catch (error) {
    process.stderr.write(`[google-surf-mcp] research broker shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

const server = createServer((socket) => {
  clients.add(socket);
  scheduleIdle();
  let buffer = '';
  socket.setNoDelay(true);
  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    if (buffer.length > 64 * 1024 * 1024) {
      socket.destroy(new Error('research broker request exceeded 64 MiB'));
      return;
    }
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line) void handle(socket, line);
    }
  });
  socket.on('close', () => {
    for (const [requestId, pending] of requestControllers) {
      if (pending.socket !== socket || !pending.read) continue;
      if (pending.coalescedKey) {
        const shared = readInflight.get(pending.coalescedKey);
        shared?.subscribers.delete(requestId);
        if (shared && shared.subscribers.size === 0) shared.controller.abort();
      } else {
        pending.controller.abort();
      }
    }
    clients.delete(socket);
    scheduleIdle();
  });
  socket.on('error', () => {});
});

server.on('error', async () => {
  await releaseOwner(ownership.directory, ownership.owner);
  process.exit(1);
});
const memoryTimer = setInterval(() => {
  if (stopping) return;
  const status = service.status();
  // Background work of a store that is about to be compacted is not worth finishing first.
  if (compactDue && Date.now() - lastRequestAt >= compactIdleMs && !activeRequests && !status.drain_requested) {
    void service.requestDrain().then(() => scheduleIdle());
    return;
  }
  if (!config.workerSoftMemoryBytes) { if (status.drain_requested) scheduleIdle(); return; }
  if (process.memoryUsage.rss() >= config.workerSoftMemoryBytes) {
    if (!status.drain_requested && (status.background_jobs || status.scheduled_graph_jobs)) void service.requestDrain();
  } else if (!status.drain_requested) return;
  scheduleIdle();
}, 1_000);
memoryTimer.unref();
server.listen(endpoint);
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
process.once('SIGHUP', () => void stop());
