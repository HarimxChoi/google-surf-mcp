import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { RecordId } from 'surrealdb';
import type {
  ArtifactReference, CatalogAccessTier, CatalogAssetKind, CatalogWriteOperation, RetrievalIndexItem
} from '../contracts.js';

export interface GraphSearchSeed {
  projection_id: string;
  project_id: string;
  node_id: string;
  score: number;
}

export type RecordWithId<T> = T & { id: RecordId };

export interface CodeSourceManifestEntry {
  entry_id: string;
  path: string;
  root: string;
  tracked: boolean;
  size: number;
  content_hash: string;
}

export interface RetrievalItemState {
  item_id: string;
  project_id: string;
  source_family: 'document' | 'code';
  source_id: string;
  content_hash: string;
  exact_terms: string[];
  text_hash: string;
  title: string;
  url: string;
  span_start?: number;
  span_end?: number;
  role?: string;
  embedding_model?: string;
  embedding_hash?: string;
}

export interface RetrievalDeltaResult {
  inserted: number;
  updated: number;
  removed: number;
  unchanged: number;
}

export interface RetrievalDeltaPlan extends RetrievalDeltaResult {
  changed_items: RetrievalIndexItem[];
  removed_items: RetrievalItemState[];
  previous_items: RetrievalItemState[];
}

export const UPSERT_ROWS = 'FOR $row IN $rows { UPSERT $row.id CONTENT $row.data RETURN NONE }';

export interface RetrievalScope { document_ids: string[]; source_ids: string[]; content_hashes: string[] }

export interface CommitCatalogRevisionInput {
  update_project_profile?: boolean;
  project_id: string;
  asset_id: string;
  kind: CatalogAssetKind;
  operation: CatalogWriteOperation;
  idempotency_key: string;
  request_hash: string;
  expected_revision?: number;
  body?: string;
  body_attachment?: { blob_id: string; byte_length: number };
  fields?: Record<string, unknown>;
  evidence_ids?: string[];
  artifact_references?: ArtifactReference[];
  aliases?: string[];
  protected?: boolean;
  access_tier?: CatalogAccessTier;
  set_current?: boolean;
  missing_fields?: string[];
  effective_at?: string;
  source_sequence?: number;
  source_reference?: string;
  correction_reason?: string;
}

export function withoutId<T extends object>(record: RecordWithId<T>): T {
  const { id: _id, ...value } = record;
  return value as T;
}

export function catalogRecordId(table: string, value: string): RecordId {
  return new RecordId(table, createHash('sha256').update(value).digest('hex'));
}

export interface KnowledgeWriteKey { key: string; request_hash: string }

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function rocksDbEndpoint(path: string): string {
  return `rocksdb:${resolve(path).replace(/\\/g, '/')}`;
}
