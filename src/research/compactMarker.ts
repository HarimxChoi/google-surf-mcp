import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Written next to the database once a compact run has finished. It travels with the store, so a restored older copy
// falls back to the previous search and storage behaviour by itself.
const markerPath = (root: string): string => resolve(root, 'surreal', 'compact.json');

// `update_pending`: the store was cleaned and copied, and its projects are still being indexed.
// `waiting` lists those, `tries` how often each was begun.
export interface CompactMarker { version: 1; completed_at: string; update_pending?: boolean; waiting?: string[]; tries?: Record<string, number> }

export function readCompactMarker(root: string): CompactMarker | undefined {
  return existsSync(markerPath(root)) ? JSON.parse(readFileSync(markerPath(root), 'utf8')) as CompactMarker : undefined;
}

export function isCompacted(root: string): boolean { return readCompactMarker(root)?.version === 1; }

export function writeCompactMarker(root: string, state: Partial<CompactMarker> = {}): void {
  mkdirSync(resolve(root, 'surreal'), { recursive: true });
  const partial = `${markerPath(root)}.${process.pid}.partial`;
  writeFileSync(partial, JSON.stringify({ version: 1, completed_at: new Date().toISOString(), ...state } satisfies CompactMarker));
  renameSync(partial, markerPath(root));
}
