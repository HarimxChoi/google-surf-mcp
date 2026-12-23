import { createHash } from 'node:crypto';
import type { AssertionContext, EvidenceReference } from '../contracts.js';
import type { AssertionRecord, AssertionValue, KnowledgeJobRecord } from '../contracts.js';
import {
  type ProjectPathChange, type ProjectRootInput
} from '../projectInventory.js';
import { ResearchQueryInterrupted } from '../queryControl.js';

export interface ProjectIndexInput {
  project_id: string;
  roots?: ProjectRootInput[];
  git_root?: string;
  root_mode?: 'merge' | 'replace' | 'remove';
  changed_paths?: ProjectPathChange[];
  removed_paths?: ProjectPathChange[];
}

export interface AssertionInput {
  idempotency_key?: string;
  unit?: string;
  context?: AssertionContext;
  evidence_refs?: EvidenceReference[];
  project_id: string;
  subject: string;
  predicate: string;
  object?: string;
  value?: AssertionValue;
  status?: AssertionRecord['status'];
  source: AssertionRecord['source'];
  confidence?: number;
  evidence_ids?: string[];
  ontology_version?: number;
  valid_from?: string;
  valid_to?: string;
}

export interface KnowledgeJobInput {
  project_id: string;
  kind: KnowledgeJobRecord['kind'];
  source_hash: string;
  schema_version: string;
  algorithm_version: string;
  affected_source_ids?: string[];
  request?: Record<string, unknown>;
}

export const GRAPH_ALGORITHM_VERSION = 'graphology-v14-assertion-context';

export const RETRIEVAL_ALGORITHM_VERSION = 'exact-bm25-e5-hnsw-v1';

export function knowledgeJobKey(input: Omit<KnowledgeJobInput, 'affected_source_ids'>): string {
  return createHash('sha256')
    .update(`${input.project_id}\0${input.kind}\0${input.source_hash}\0${input.schema_version}\0${input.algorithm_version}`)
    .digest('hex');
}

export function cleanProjectId(value: string): string {
  const id = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
    throw new Error('project_id must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}');
  }
  return id;
}

export function cleanText(value: string, name: string, max: number): string {
  const text = value.trim();
  if (!text) throw new Error(`${name} required`);
  if (text.length > max) throw new Error(`${name} exceeds ${max} characters`);
  return text;
}

export function ensureNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ResearchQueryInterrupted();
}

export function cleanTime(value: string | undefined, name: string): string | undefined {
  if (!value) return undefined;
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) throw new Error(`${name} must be an ISO timestamp`);
  return time.toISOString();
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export async function mapConcurrent<T, R>(
  values: T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const output = new Array<R>(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= values.length) return;
      output[index] = await worker(values[index], index);
    }
  }));
  return output;
}
