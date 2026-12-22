import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const schemas = new Map<string, unknown>();
const buildId = captureBuildId();

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  return JSON.stringify(value);
}

export function trackSchema<T extends z.ZodRawShape>(name: string, shape: T): T {
  schemas.set(name, z.toJSONSchema(z.object(shape), { target: 'draft-7', io: 'input' }));
  return shape;
}

function captureBuildId(root = dirname(fileURLToPath(import.meta.url))): string {
  const hash = createHash('sha256');
  const visit = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const target = join(path, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (/\.(?:js|ts)$/.test(entry.name)) hash.update(relative(root, target).replaceAll('\\', '/')).update('\0').update(readFileSync(target));
    }
  };
  visit(root);
  const vendor = join(root, '..', 'vendor', 'transformers.node.min.mjs');
  if (existsSync(vendor)) hash.update('vendor/transformers.node.min.mjs').update('\0').update(readFileSync(vendor));
  return hash.digest('hex');
}

export function runtimeIdentity(): { build_id: string; schema_hash: string; schema_tools: string[] } {
  return { build_id: buildId, schema_hash: createHash('sha256').update(canonicalJson(Object.fromEntries(schemas))).digest('hex'), schema_tools: [...schemas.keys()].sort() };
}

function newestChange(root: string): number {
  let newest = 0;
  for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && /\.(?:js|ts)$/.test(entry.name)) newest = Math.max(newest, statSync(join(entry.parentPath, entry.name)).mtimeMs);
  }
  return newest;
}

// Tells a process that runs old code: replaced on disk since it started, or built before the source next to it changed.
export function buildStatus(root = dirname(fileURLToPath(import.meta.url)), loaded = buildId): {
  build_id: string; built_at: string; restart_needed: boolean; rebuild_needed: boolean; source_changed_at?: string;
} {
  const built = newestChange(root), source = join(root, '..', 'src');
  const changed = root !== source && existsSync(source) ? newestChange(source) : 0;
  return { build_id: loaded, built_at: new Date(built).toISOString(), restart_needed: captureBuildId(root) !== loaded,
    rebuild_needed: changed > built, ...(changed > built ? { source_changed_at: new Date(changed).toISOString() } : {}) };
}
