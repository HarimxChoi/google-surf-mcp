import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Written next to the database once a compact run has finished. It travels with the store, so a restored older copy
// falls back to the previous search and storage behaviour by itself.
const markerPath = (root: string): string => resolve(root, 'surreal', 'compact.json');

export interface CompactMarker { version: 1; completed_at: string }

export function isCompacted(root: string): boolean {
  if (!existsSync(markerPath(root))) return false;
  return (JSON.parse(readFileSync(markerPath(root), 'utf8')) as CompactMarker).version === 1;
}

export function writeCompactMarker(root: string): void {
  mkdirSync(resolve(root, 'surreal'), { recursive: true });
  writeFileSync(markerPath(root), JSON.stringify({ version: 1, completed_at: new Date().toISOString() } satisfies CompactMarker));
}
