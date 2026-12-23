// Decides when the service compacts a large local store by itself, and tells the user about it.
import { readFileSync } from 'node:fs';
import { readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { osNotify } from '../notify.js';
import { isCompacted } from './compactMarker.js';

export const AUTO_COMPACT_IDLE_MS = 5 * 60_000;
// After this many runs that made room for a request, the next one finishes.
const MAX_YIELDS = 3;
const DAY = 24 * 60 * 60_000;
// A failed run is tried again after 1, 4 and then every 7 days, until one has finished.
const retryDays = (errors = 1): number => Math.min(7, Math.max(1, errors) ** 2);

export interface AutoCompactState {
  // `new`: the store was made by a version that needs no run.
  status: 'new' | 'planned' | 'running' | 'stopped' | 'blocked' | 'done';
  at: string;
  bytes?: number;
  yields?: number;
  errors?: number;
  reason?: string;
  bytes_after?: number;
  old_store?: string;
}

interface AutoCompactConfig { root: string; endpoint?: string; fastSearch?: boolean; autoCompact?: boolean; autoCompactMinBytes?: number }

const file = (root: string): string => join(root, 'compact-state.json');

export function readAutoCompact(root: string): AutoCompactState | undefined {
  try { return JSON.parse(readFileSync(file(root), 'utf8')) as AutoCompactState; } catch { return undefined; }
}

export async function writeAutoCompact(root: string, state: Omit<AutoCompactState, 'at'>): Promise<void> {
  const partial = `${file(root)}.${process.pid}.partial`;
  await writeFile(partial, JSON.stringify({ ...state, at: new Date().toISOString() }));
  await rename(partial, file(root));
}

async function storeBytes(root: string): Promise<number> {
  const directory = join(root, 'surreal'), entries = await readdir(directory, { withFileTypes: true, recursive: true }).catch(() => []);
  const sizes = await Promise.all(entries.filter(entry => entry.isFile()).map(entry => stat(join(entry.parentPath, entry.name)).then(info => info.size, () => 0)));
  return sizes.reduce((sum, size) => sum + size, 0);
}

export const gigabytes = (bytes = 0): string => `${(bytes / 1e9).toFixed(1)} GB`;

export function desktopNotice(body: string): void {
  if (process.env.SURF_CLOUD_MODE !== 'true' && !process.env.CI) void osNotify('google-surf-mcp', body);
}

// The size of a store that is due, or undefined. The first time, the user is told in advance.
// The run stays planned until one has finished. After that the store is the user's to manage, also when the old copy is put back.
export async function autoCompactDue(config: AutoCompactConfig): Promise<number | undefined> {
  if (config.autoCompact === false || config.fastSearch === false || config.endpoint || isCompacted(config.root)) return undefined;
  const bytes = await storeBytes(config.root), state = readAutoCompact(config.root);
  if (!bytes && !state) await writeAutoCompact(config.root, { status: 'new' }).catch(() => {});
  if (state?.status === 'done' || state?.status === 'new') return undefined;
  if (bytes < (config.autoCompactMinBytes ?? 256e6)) return undefined;
  if (state?.status === 'blocked' && Date.now() - Date.parse(state.at) < retryDays(state.errors) * DAY) return undefined;
  if (!state) {
    await writeAutoCompact(config.root, { status: 'planned', bytes });
    desktopNotice(`The project database (${gigabytes(bytes)}) will be compacted once it is not in use. The old one is kept.`);
  }
  return bytes;
}

// `running` was left by a run that a power cut or a shutdown ended; the next one goes through to the end.
export const mayYield = (state: AutoCompactState | undefined): boolean => state?.status !== 'running' && (state?.yields ?? 0) < MAX_YIELDS;

const shown = new Set<string>();

// One sentence for a tool answer, once per process and state.
export function autoCompactNotice(root: string): string | undefined {
  const state = readAutoCompact(root);
  if (!state || state.status === 'new' || (state.status !== 'done' && isCompacted(root)) || (state.status === 'done' && Date.now() - Date.parse(state.at) > 7 * DAY)) return undefined;
  const text = state.status === 'done'
    ? `Tell the user: the project database was compacted from ${gigabytes(state.bytes)} to ${gigabytes(state.bytes_after)}. The old one is kept in ${state.old_store}; it can be deleted once everything works.`
    : state.status === 'blocked'
      ? `Tell the user: the project database (${gigabytes(state.bytes)}) could not be compacted: ${state.reason}. It is tried again in ${retryDays(state.errors)} days; \`google-surf-mcp memory compact\` runs it now.`
      : `Tell the user: the project database (${gigabytes(state.bytes)}) will be compacted automatically when it has not been used for five minutes. SURF_RESEARCH_AUTO_COMPACT=false turns this off.`;
  const key = `${root}\0${state.status}`;
  if (shown.has(key)) return undefined;
  shown.add(key);
  return text;
}
