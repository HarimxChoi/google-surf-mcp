import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, link, lstat, mkdir, open, readdir, readFile, rename, rm, stat, statfs, symlink, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { constants, setPriority } from 'node:os';
import { gzipSync } from 'node:zlib';
import { Table, type RecordId, type Surreal } from 'surrealdb';
import { acquireOwner, releaseOwner } from './brokerOwner.js';
import { writeCompactMarker } from './compactMarker.js';
import { JobSourceArchive } from './jobSourceArchive.js';
import { ResearchService, type ResearchServiceOptions } from './service.js';

const HOUR = 60 * 60_000;
// Shorter lists stay in the job row; moving them saves nothing.
const MIN_ARCHIVED_SOURCES = 20;
// Tables that hold indexes, or change while the indexes are brought up to date. Every other table must hold the rows it was given.
const INDEX_TABLES = new Set(['graph_search_node', 'graph_projection', 'code_symbol', 'code_relation', 'code_card', 'ontology_term', 'chunk', 'document',
  'project_document', 'knowledge_job', 'retrieval_exact', 'retrieval_item', 'retrieval_vector', 'retrieval_generation', 'embedding_cache']);

export interface CompactOptions {
  // Arguments for a new Node process that calls runCompactStage on the same store.
  stageCommand: string[];
  log?: (message: string) => void;
  // Only cleans and copies, which takes minutes; the service then indexes the projects in the background.
  quick?: boolean;
  // Stops the run before the swap and leaves the store as it was.
  signal?: AbortSignal;
  yields?: boolean;
}

export class CompactStopped extends Error {}
export class StoreInUse extends Error {}

// The new store is a fraction of the old one, which nobody knows before the copy. The run stops before the drive is full.
const MIN_FREE_BYTES = 2e9;

interface StageResult { steps: Record<string, unknown>; waiting?: string[] }

export interface CompactReport {
  bytes_before: number;
  bytes_after: number;
  elapsed_ms: number;
  // The old store and graphs, untouched. Delete the folder once the new store has proved itself.
  old_store: string;
  steps: Record<string, unknown>;
}

async function files(directory: string): Promise<Array<{ path: string; bytes: number }>> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true }).catch(() => []);
  return await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
    const path = join(entry.parentPath, entry.name);
    return { path, bytes: (await stat(path)).size };
  }));
}

const total = (rows: Array<{ bytes: number }>): number => rows.reduce((sum, row) => sum + row.bytes, 0);

async function freeBytes(path: string): Promise<number> {
  const disk = await statfs(path);
  return disk.bavail * disk.bsize;
}

async function requireSpace(path: string, bytes: number): Promise<void> {
  const free = await freeBytes(path);
  if (free < bytes) {
    throw new Error(`compact needs ${(bytes / 1e9).toFixed(1)} GB free on the drive of ${path}; ${(free / 1e9).toFixed(1)} GB is free`);
  }
}

async function rowsOf<T>(db: Surreal, sql: string, vars: Record<string, unknown> = {}): Promise<T[]> {
  return (await db.query<[T[]]>(sql, vars).collect())[0];
}

async function inBatches<T>(rows: T[], size: number, work: (batch: T[]) => Promise<unknown>): Promise<void> {
  for (let index = 0; index < rows.length; index += size) await work(rows.slice(index, index + size));
}

async function tableCounts(db: Surreal): Promise<Record<string, number>> {
  const [info] = await db.query<[{ tables: Record<string, string> }]>('INFO FOR DB').collect();
  const counts: Record<string, number> = {};
  for (const table of Object.keys(info.tables).filter(name => !INDEX_TABLES.has(name)).sort()) {
    counts[table] = (await rowsOf<{ n: number }>(db, `SELECT count() AS n FROM ${table} GROUP ALL`))[0]?.n ?? 0;
  }
  return counts;
}

// An active document whose version pointer is empty or points at a removed version is never found by keyword search.
async function relinkDocuments(db: Surreal): Promise<Record<string, number>> {
  const members = await rowsOf<{ id: RecordId; document_id: string; active_chunk_set_id?: string }>(db,
    "SELECT id, document_id, active_chunk_set_id FROM project_document WHERE state = 'lexical_active'");
  const versions = new Map<string, string[]>(), unversioned = new Set<string>();
  for (const row of await rowsOf<{ document_id: string; chunk_set_id?: string }>(db,
    'SELECT document_id, chunk_set_id FROM chunk GROUP BY document_id, chunk_set_id')) {
    if (row.chunk_set_id) versions.set(row.document_id, [...versions.get(row.document_id) ?? [], row.chunk_set_id]);
    else unversioned.add(row.document_id);
  }
  const current = new Map((await rowsOf<{ id: string; content_hash?: string }>(db, 'SELECT record::id(id) AS id, content_hash FROM document'))
    .map(row => [row.id, row.content_hash]));
  const fixes: Array<{ id: RecordId; version: string }> = [];
  let unresolved = 0;
  for (const member of members) {
    const known = versions.get(member.document_id) ?? [];
    // An empty pointer is correct for documents saved before versions existed.
    if (!known.length || (member.active_chunk_set_id ? known.includes(member.active_chunk_set_id) : unversioned.has(member.document_id))) continue;
    const version = known.find(value => value === current.get(member.document_id)) ?? (known.length === 1 ? known[0] : undefined);
    if (version) fixes.push({ id: member.id, version }); else unresolved++;
  }
  await inBatches(fixes, 100, batch => db.query(
    'FOR $fix IN $fixes { UPDATE $fix.id SET active_chunk_set_id = $fix.version RETURN NONE; };', { fixes: batch }).collect());
  return { relinked: fixes.length, unresolved };
}

// The service only reads the active code snapshot and deletes the others after each index run; this removes what was left behind.
// Rows of old code snapshots stay behind: only rows of the snapshot in use are listed, if that snapshot has any.
async function activeCodeRows(db: Surreal, table: string): Promise<RecordId[]> {
  const projects = await rowsOf<{ project_id: string; snapshot_id?: string }>(db,
    'SELECT project_id, active_code_snapshot_id ?? active_source_snapshot_id AS snapshot_id FROM project');
  let ids: RecordId[] = [];
  for (const { project_id, snapshot_id } of projects) {
    const current = snapshot_id ? await rowsOf<RecordId>(db,
      `SELECT VALUE id FROM ${table} WHERE project_id = $project_id AND snapshot_id = $snapshot_id`, { project_id, snapshot_id }) : [];
    ids = ids.concat(current.length ? current
      : await rowsOf<RecordId>(db, `SELECT VALUE id FROM ${table} WHERE project_id = $project_id`, { project_id }));
  }
  return ids;
}

// A failed batch is rolled back as a whole, so writing it again is safe.
async function insertRows(db: Surreal, table: string, rows: unknown[]): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await db.query('INSERT INTO $table $rows RETURN NONE', { table: new Table(table), rows }).collect();
      return;
    } catch (error) {
      if (attempt >= 20 || !/conflict/i.test(String(error))) throw error;
      await new Promise(done => setTimeout(done, 50 * (attempt + 1)));
    }
  }
}

// Facts recorded more than once with the same content become one: the earliest stays and takes over the evidence of the others.
// A fact or evidence that something else names is never removed, and the removed rows are written to the archive folder first.
async function mergeFacts(db: Surreal, root: string): Promise<{ facts_merged: number; evidence_merged: number }> {
  type Fact = { id: RecordId; assertion_id: string; status: string; evidence_ids: string[]; recorded_at: string; supersedes_assertion_id?: string };
  type Evidence = { id: RecordId; evidence_id: string; created_at?: string };
  const content = (row: object, ...own: string[]): string => JSON.stringify(Object.entries(row).filter(([key, value]) => key !== 'id'
    && !own.includes(key) && value !== undefined).sort(([a], [b]) => a < b ? -1 : 1));
  const groups = <T>(rows: T[], key: (row: T) => string): T[][] => {
    const found = new Map<string, T[]>();
    for (const row of rows) { const k = key(row), group = found.get(k); if (group) group.push(row); else found.set(k, [row]); }
    return [...found.values()];
  };
  const facts = await rowsOf<Fact>(db, 'SELECT * FROM assertion'), evidence = await rowsOf<Evidence>(db, 'SELECT * FROM evidence');
  const named = new Set<string>(facts.flatMap(row => row.supersedes_assertion_id ?? []));
  for (const ids of [
    await rowsOf<string[]>(db, 'SELECT VALUE [target_assertion_id, replacement_assertion_id] FROM assertion_correction'),
    await rowsOf<string[]>(db, 'SELECT VALUE [record_id] FROM knowledge_write_receipt'),
    await rowsOf<string[]>(db, 'SELECT VALUE evidence_ids ?? [] FROM catalog_revision'),
    await rowsOf<string[]>(db, 'SELECT VALUE evidence_ids ?? [] FROM ontology_term'),
  ]) for (const id of ids.flat()) named.add(id);

  const kept = new Map<string, string>(), oldEvidence: Evidence[] = [];
  for (const group of groups(evidence, row => content(row, 'evidence_id', 'created_at'))) {
    group.sort((a, b) => (a.created_at ?? '') < (b.created_at ?? '') ? -1 : 1);
    for (const row of group.slice(1)) if (!named.has(row.evidence_id)) { kept.set(row.evidence_id, group[0].evidence_id); oldEvidence.push(row); }
  }
  const oldFacts: Fact[] = [], evidenceOf = new Map<Fact, string[]>(facts.map(row => [row, (row.evidence_ids ?? []).map(id => kept.get(id) ?? id)]));
  for (const group of groups(facts.filter(row => ['suggested', 'confirmed'].includes(row.status)), row => content(row, 'assertion_id', 'evidence_ids', 'recorded_at'))) {
    group.sort((a, b) => a.recorded_at < b.recorded_at ? -1 : 1);
    const extra = group.slice(1).filter(row => !named.has(row.assertion_id));
    evidenceOf.set(group[0], [group[0], ...extra].flatMap(row => evidenceOf.get(row)!));
    oldFacts.push(...extra);
  }
  if (!oldFacts.length && !oldEvidence.length) return { facts_merged: 0, evidence_merged: 0 };
  const lines = [...oldFacts, ...oldEvidence].map(({ id, ...row }) => JSON.stringify({ table: String(id.table), ...row })).join('\n');
  await mkdir(join(root, 'archive'), { recursive: true });
  await writeFile(join(root, 'archive', `merged-facts-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl.gz`), gzipSync(lines), { flush: true });
  const removed = new Set(oldFacts), changed = facts.flatMap(row => {
    const ids = [...new Set(evidenceOf.get(row)!)];
    return removed.has(row) || JSON.stringify(ids) === JSON.stringify(row.evidence_ids ?? []) ? [] : [{ id: row.id, ids }];
  });
  await inBatches(changed, 200, batch => db.query('FOR $row IN $rows { UPDATE $row.id SET evidence_ids = $row.ids RETURN NONE; };', { rows: batch }).collect());
  await inBatches([...oldFacts, ...oldEvidence], 500, batch => db.query('DELETE $ids RETURN NONE', { ids: batch.map(row => row.id) }).collect());
  return { facts_merged: oldFacts.length, evidence_merged: oldEvidence.length };
}

const COPY_LANES = 8;
const CODE_TABLES = new Set(['code_symbol', 'code_relation', 'code_card']);
// The text indexes of chunks and bodies stay in place: eight writers keep them up faster than one later build (34 s copy
// plus 730 s build, against 423 s copy, on the small test copy).
const DEFERRED_INDEXES = [['graph_search_node', 'graph_search_text'], ['retrieval_vector', 'retrieval_vector_embedding']] as const;
const LARGE_ROWS = /body|blob|chunk|knowledge_job|revision/;

// Deleting old entries needs memory for every key at once, so the rows in use move to an empty store instead.
async function copyRows(from: Surreal, to: Surreal, fast: boolean, log: (message: string) => void): Promise<Record<string, number>> {
  const [info] = await from.query<[{ tables: Record<string, string> }]>('INFO FOR DB').collect();
  const tables = Object.keys(info.tables).sort(), copied: Record<string, number> = {};
  // An empty store starts with built-in rows of its own.
  for (const table of tables) await to.query(`DELETE ${table} RETURN NONE`).collect();
  // Built after the rows are repaired.
  await to.query(DEFERRED_INDEXES.map(([table, name]) => `REMOVE INDEX IF EXISTS ${name} ON TABLE ${table}`).join(';')).collect();
  for (const table of tables) {
    const at = performance.now(), size = LARGE_ROWS.test(table) ? 50 : 1_000;
    // The engine reads the whole rest of a table for an open range with a limit, so the ids are listed once instead.
    const ids = CODE_TABLES.has(table) ? await activeCodeRows(from, table)
      // Written again when the graphs are built. The cache holds vectors of code texts for the most part.
      : table === 'graph_search_node' || (fast && table === 'embedding_cache') ? []
      : await rowsOf<RecordId>(from, `SELECT VALUE id FROM ${table}${fast && table === 'retrieval_vector' ? " WHERE source_family != 'code'" : ''}`);
    let next = 0;
    await Promise.all(Array.from({ length: COPY_LANES }, async () => {
      while (next < ids.length) {
        const rows = await rowsOf<Record<string, unknown>>(from, 'SELECT * FROM $ids', { ids: ids.slice(next, next += size) });
        // An entry whose vector stays behind must say so, or the vector would never be made again without fast search.
        if (fast && table === 'retrieval_item') for (const row of rows) if (row.source_family === 'code') { delete row.embedding_model; delete row.embedding_hash; }
        await insertRows(to, table, rows);
      }
    }));
    copied[table] = ids.length;
    if (performance.now() - at > 5_000) log(`  ${table}: ${copied[table]} rows in ${Math.round((performance.now() - at) / 1_000)} s`);
  }
  return copied;
}

async function archiveJobSources(db: Surreal, root: string): Promise<Record<string, number>> {
  const jobs = await rowsOf<{ id: RecordId; n: number }>(db,
    "SELECT id, array::len(affected_source_ids ?? []) AS n FROM knowledge_job WHERE status = 'done'");
  const long = jobs.filter(job => job.n >= MIN_ARCHIVED_SOURCES);
  if (!long.length) return { archived_jobs: 0 };
  const archive = new JobSourceArchive();
  await inBatches(long, 100, async batch => {
    for (const job of await rowsOf<{ job_id: string; affected_source_ids: string[] }>(db,
      'SELECT job_id, affected_source_ids FROM $ids WHERE id != NONE', { ids: batch.map(row => row.id) })) {
      archive.add(job.job_id, job.affected_source_ids);
    }
  });
  const name = `job-sources-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl.gz`;
  // The file is complete on disk before the first row lets go of its list.
  const archiveBytes = await archive.write(root, name);
  await inBatches(long, 100, batch => db.query(
    'FOR $job IN $jobs { UPDATE $job.id MERGE { affected_source_ids: [], affected_source_count: $job.n, affected_sources_archive: $name } RETURN NONE; };',
    { jobs: batch, name }).collect());
  return { archived_jobs: long.length, archive_bytes: archiveBytes };
}

async function buildIndexes(db: Surreal, definitions: Array<[table: string, name: string, definition: string]>): Promise<Record<string, unknown>> {
  await Promise.all(definitions.map(([, , definition]) => db.query(`${definition} CONCURRENTLY`).collect()));
  for (const [table, name] of definitions) {
    for (;;) {
      const [info] = await db.query<[{ building?: { status?: string; error?: string } }]>(`INFO FOR INDEX ${name} ON TABLE ${table}`).collect();
      const status = info.building?.status ?? 'ready';
      if (info.building?.error || status === 'error') throw new Error(`building ${name} failed: ${JSON.stringify(info)}`);
      if (status === 'ready') break;
      await new Promise(done => setTimeout(done, 500));
    }
  }
  return { built: definitions.map(([, name]) => name) };
}

const WORK_DIRECTORY = 'compact-new';

async function removeWork(work: string): Promise<void> {
  const archive = join(work, 'archive');
  // Only the link goes, never the folder behind it.
  if ((await lstat(archive).catch(() => undefined))?.isSymbolicLink()) await unlink(archive);
  await rm(work, { recursive: true, force: true });
}

// The new store gets a graphs folder of its own, so that replacing a graph never touches a file of the old store.
async function linkGraphs(root: string, work: string): Promise<void> {
  await mkdir(join(work, 'graphs'), { recursive: true });
  for (const { path } of await files(join(root, 'graphs'))) {
    const target = join(work, 'graphs', path.slice(join(root, 'graphs').length + 1));
    await mkdir(resolve(target, '..'), { recursive: true });
    await link(path, target).catch(() => copyFile(path, target));
  }
}

// Runs in a process of its own: the engine reads its settings only when a store opens and keeps the files until it exits.
export async function runCompactStage(options: ResearchServiceOptions, log: (message: string) => void, quick = false): Promise<StageResult> {
  Object.assign(process.env, {
    // Waiting for the disk after each small commit takes hours on a hard disk. The files are flushed before they are used.
    SURREAL_DATASTORE_SYNC_DATA: 'never', SURREAL_ROCKSDB_ENABLE_BLOB_GC: 'false', SURREAL_ROCKSDB_BLOB_COMPRESSION_TYPE: 'zstd',
    SURREAL_ROCKSDB_THREAD_COUNT: '4', SURREAL_ROCKSDB_JOBS_COUNT: '4',
    // Parallel writers need recent changes in memory to check for conflicts.
    SURREAL_ROCKSDB_WRITE_BUFFER_SIZE: String(128 * 1024 * 1024), SURREAL_ROCKSDB_MAX_WRITE_BUFFER_NUMBER: '8',
  });
  // The native engine does not keep the process alive on its own.
  const keepAlive = setInterval(() => {}, HOUR);
  const root = resolve(options.root), work = join(root, WORK_DIRECTORY), steps: Record<string, unknown> = {};
  const settings = { ...options, queryTimeoutMs: Infinity, openTimeoutMs: HOUR };
  const old = new ResearchService({ ...settings, root }), service = new ResearchService({ ...settings, root: work });
  const step = async <T extends object>(name: string, message: string, run: () => Promise<T>): Promise<T> => {
    log(message);
    const at = performance.now(), result = await run();
    steps[name] = { ...result, ms: Math.round(performance.now() - at) };
    log(`  ${JSON.stringify(steps[name])}`);
    return result;
  };
  try {
    log('opening the store');
    const from = await old.maintenanceStore().open(), store = service.maintenanceStore(), db = await store.open();
    store.compacted = true;
    // Fast search needs no text or vector index in the database, so the new store has none to defer.
    const definitions = await Promise.all((store.wordsInMemory ? [] : DEFERRED_INDEXES).map(async ([table, name]): Promise<[string, string, string]> => {
      const [info] = await db.query<[{ indexes: Record<string, string> }]>(`INFO FOR TABLE ${table}`).collect();
      return [table, name, info.indexes[name]!];
    }));
    const rows = await step('copy', 'copying the rows in use into a new store', () => copyRows(from, db, store.documentVectorsOnly, log));
    await old.close();
    await step('documents', 'reconnecting documents to their current version', () => relinkDocuments(db));
    const merged = await step('facts', 'merging facts that were recorded more than once', () => mergeFacts(db, work));
    await step('vectors', 'checking and relabeling old vectors', () => service.relabelStaleVectors());
    // Projects used last are indexed first; the inbox holds everything without a project and takes longest.
    const waiting = quick ? (await store.listProjects()).filter(project => project.status !== 'forgotten')
      .sort((a, b) => Number(a.project_id === 'inbox') - Number(b.project_id === 'inbox') || (a.updated_at < b.updated_at ? 1 : -1))
      .map(project => project.project_id) : undefined;
    if (!quick) await step('update', 'bringing the indexes and graphs of every project up to date', () => service.finishIndexes(log));
    await step('jobs', 'archiving source lists of finished jobs', () => archiveJobSources(db, work));
    if (definitions.length) await step('indexes', 'building the graph and vector indexes', () => buildIndexes(db, definitions));
    const after = await tableCounts(db), expected: Record<string, number> = { ...rows,
      assertion: rows.assertion - merged.facts_merged, evidence: rows.evidence - merged.evidence_merged };
    const changed = Object.keys(after).filter(table => after[table] !== expected[table]);
    if (changed.length) throw new Error(`row counts differ in ${changed.map(table => `${table} (${expected[table]} -> ${after[table]})`).join(', ')}`);
    return { steps, waiting };
  } finally {
    await Promise.race([Promise.allSettled([service.close(), old.close()]), new Promise(done => setTimeout(done, 5 * 60_000).unref())]);
    clearInterval(keepAlive);
  }
}

// `command` starts a process that calls runCompactStage and prints the result as JSON.
async function stageProcess(root: string, command: string[], log: (message: string) => void, signal?: AbortSignal, background = false): Promise<StageResult> {
  if (signal?.aborted) throw new CompactStopped('compact stopped before it began');
  const child = spawn(process.execPath, command, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let output = '', errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  createInterface({ input: child.stderr }).on('line', line => { errors = `${errors}${line}\n`.slice(-2_000); log(line); });
  if (background && child.pid) try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
  const stop = () => { child.kill('SIGKILL'); };
  signal?.addEventListener('abort', stop, { once: true });
  let full = false;
  const watch = setInterval(() => void freeBytes(root).then(free => { if (free < MIN_FREE_BYTES) { full = true; stop(); } }, () => {}), 2_000);
  const [code, killed] = await once(child, 'close') as [number | null, string | null];
  clearInterval(watch);
  signal?.removeEventListener('abort', stop);
  if (full) throw new Error(`compact stopped, the store was left as it was: less than ${MIN_FREE_BYTES / 1e9} GB is free on the drive of ${root}`);
  if (signal?.aborted) throw new CompactStopped('compact stopped, the store was left as it was');
  if (code !== 0) throw new Error(`compact stopped, the store was left as it was: exit ${killed ?? code}\n${errors}`);
  return JSON.parse(output) as StageResult;
}

// Written before the finished store is swapped in. After a power cut during the swap the next owner of the store completes it;
// it would otherwise start with an empty store.
const swapFile = (root: string): string => join(root, 'compact-swap.json');
const exists = async (path: string): Promise<boolean> => await stat(path).then(() => true, () => false);

export async function completeSwap(root: string): Promise<boolean> {
  const old = await readFile(swapFile(root), 'utf8').then(text => (JSON.parse(text) as { old: string }).old, () => undefined);
  if (!old) return false;
  const work = join(root, WORK_DIRECTORY);
  for (const name of ['graphs', 'surreal']) {
    if (!await exists(join(work, name))) continue;
    // A program without this check may have made an empty store meanwhile.
    if (await exists(join(root, name))) await rename(join(root, name), join(old, await exists(join(old, name)) ? `${name}-${Date.now()}` : name));
    await rename(join(work, name), join(root, name));
  }
  await rm(swapFile(root), { force: true });
  await rm(join(root, 'search-cache'), { recursive: true, force: true });
  return true;
}

export async function compactStore(options: ResearchServiceOptions, compact: CompactOptions): Promise<CompactReport> {
  if (options.endpoint) throw new Error('compact works on the local embedded store only');
  const root = resolve(options.root), store = join(root, 'surreal'), work = join(root, WORK_DIRECTORY), started = performance.now();
  if (!(await files(store)).length && !await exists(swapFile(root))) throw new Error(`no store found in ${root}`);
  const ownership = await acquireOwner(root, { task: 'compact', yields: compact.yields });
  if (!ownership) throw new StoreInUse('the research service is using this store; stop its clients, run `google-surf-mcp daemon drain`, then retry');
  try {
    await completeSwap(root);
    const before = await files(store);
    await requireSpace(root, total(before) / 4 + MIN_FREE_BYTES);
    for (const name of await readdir(root)) if (name.startsWith(WORK_DIRECTORY)) await removeWork(join(root, name));
    await mkdir(work);
    // Files are only added to the archive, so both stores share it.
    await mkdir(join(root, 'archive'), { recursive: true });
    await symlink(join(root, 'archive'), join(work, 'archive'), 'junction');
    await linkGraphs(root, work);
    const { steps, waiting } = await stageProcess(root, compact.stageCommand, compact.log ?? (() => {}), compact.signal, compact.quick);
    writeCompactMarker(work, waiting ? { update_pending: true, waiting } : {});
    const made = await files(join(work, 'surreal'));
    for (const { path } of [...made, ...await files(join(work, 'graphs'))]) {
      const file = await open(path, 'r+');
      try { await file.sync(); } finally { await file.close(); }
    }
    const old = join(root, `before-compact-${new Date().toISOString().replace(/[:.]/g, '-')}`), moved: Array<[string, string]> = [];
    await mkdir(old);
    await mkdir(join(root, 'graphs'), { recursive: true });
    await writeFile(swapFile(root), JSON.stringify({ old }), { flush: true });
    try {
      for (const name of ['graphs', 'surreal']) for (const [from, to] of [[join(root, name), join(old, name)], [join(work, name), join(root, name)]]) {
        await rename(from, to);
        moved.unshift([from, to]);
      }
    } catch (error) {
      for (const [from, to] of moved) await rename(to, from);
      await rm(swapFile(root), { force: true });
      throw error;
    }
    await rm(swapFile(root), { force: true });
    // Only a copy of what the store holds; without it the first search of a project builds it again.
    await rm(join(root, 'search-cache'), { recursive: true, force: true }).then(() => rename(join(work, 'search-cache'), join(root, 'search-cache'))).catch(() => {});
    await removeWork(work);
    return { bytes_before: total(before), bytes_after: total(made), elapsed_ms: Math.round(performance.now() - started), old_store: old, steps };
  } catch (error) {
    // Somebody waits for the store, and deleting the unfinished copy can take a while.
    await releaseOwner(ownership.directory, ownership.owner);
    const left = `${work}-${ownership.owner.owner_id}`;
    await rename(work, left).then(() => removeWork(left)).catch(() => {});
    throw error;
  } finally {
    await releaseOwner(ownership.directory, ownership.owner);
  }
}
