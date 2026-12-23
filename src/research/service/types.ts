import { type JobHealth } from '../jobHealth.js';
import type {
  ArtifactReference, CatalogAccessTier, CatalogAssetKind, CatalogWriteOperation, LocalSearchHit
} from '../contracts.js';
import { embeddingContract, type EmbeddingProvider } from '../dense.js';
import {
  type RepositoryClient
} from '../github.js';

export interface ResearchServiceOptions {
  enabled: boolean;
  root: string;
  endpoint?: string;
  databaseNamespace?: string;
  databaseName?: string;
  vectorModel?: string;
  vectorLowMemory?: boolean;
  vectorThreads?: number;
  vectorBatchSize?: number;
  vectorBackend?: 'hnsw' | 'exhaustive' | 'compact';
  // Search from indexes in memory; code is found by the words of its functions and gets no vectors.
  fastSearch?: boolean;
  embeddingProvider?: EmbeddingProvider;
  repositoryAuto?: boolean;
  repositoryMaxSourceBytes?: number;
  repositoryMaxSourceFiles?: number;
  repositoryClient?: RepositoryClient;
  queryTimeoutMs?: number;
  openTimeoutMs?: number;
  graphCacheMaxBytes?: number;
}

export interface ResearchServiceStatus {
  enabled: boolean;
  state: string;
  root: string;
  vector: 'off' | 'on';
  external_sync: 'off';
  database_open: boolean;
  background_jobs: number;
  active_background_jobs: number;
  queued_background_jobs: number;
  repository_jobs: number;
  scheduled_graph_jobs: number;
  drain_requested: boolean;
  graph_projection_cache: number;
  graph_artifact_cache: number;
  graph_cache_bytes: number;
}

export interface ResearchQueryState {
  request_id: string;
  project_ids: string[];
  query_hash: string;
  status: 'running' | 'cancel_requested' | 'completed' | 'partial' | 'cancelled' | 'failed';
  phase: 'embedding' | 'retrieval' | 'graph' | 'rerank' | 'complete';
  completed_lanes: RetrievalLane[];
  degraded_lanes: RetrievalLane[];
  started_at: string;
  updated_at: string;
  deadline_ms?: number;
  cancel_reason?: string;
  error?: string;
}

export interface ResearchSearchBatchResult {
  request_id: string;
  queries: string[];
  results: LocalSearchHit[];
  pre_rerank_results?: LocalSearchHit[];
  reranker: 'rrf_only' | 'local_vector' | 'not_completed';
  partial: boolean;
  completed_lanes: RetrievalLane[];
  incomplete_reason?: string;
  graph_project_count: number;
  degraded_lanes: RetrievalLane[];
  timings: { embedding_ms: number; retrieval_ms: number; rerank_ms: number };
  candidate_counts: { exact: number; bm25: number; vector: number; graph: number; fused: number };
}

export interface ResearchPassiveStatus extends ResearchServiceStatus {
  passive: true;
  // Stored job counts from the last time the database was open.
  jobs: JobHealth | null;
  observed_at: string;
  process: {
    process_class: 'in_process' | 'research_broker';
    pid: number;
    parent_pid: number;
    uptime_ms: number;
    rss_bytes: number;
    peak_rss_bytes: number;
    private_bytes: null;
    heap_total_bytes: number;
    heap_used_bytes: number;
    external_bytes: number;
    array_buffers_bytes: number;
  };
  runtime: {
    google_surf_mcp: string;
    node: string;
    platform: NodeJS.Platform;
    arch: string;
    surrealdb_node: string | null;
    surrealdb_engine: string | null;
  };
  capabilities: {
    persistent_store: 'surrealdb_rocksdb' | 'surrealdb_remote';
    remote_endpoint?: string;
    vector_index: 'hnsw' | 'exhaustive' | 'compact';
    vector_dimensions: number;
    embedding_contract?: ReturnType<typeof embeddingContract>;
    embedding?: import('../dense.js').EmbeddingDiagnostics;
    storage_cache_budgets?: Record<string, string>;
    passive_health_opens_database: false;
  };
}

export type ResearchStatusObservation = ResearchPassiveStatus | (ResearchServiceStatus & {
  passive: true;
  observed_at: string;
  cached_status: true;
  broker_observation: 'not_connected';
  last_status_observed_at: string | null;
  capabilities: Pick<ResearchPassiveStatus['capabilities'], 'passive_health_opens_database'>;
  observation_error?: string;
});

export interface CatalogWriteInput {
  project_id: string;
  kind: CatalogAssetKind;
  operation: CatalogWriteOperation;
  asset_id?: string;
  expected_revision?: number;
  idempotency_key: string;
  body?: string;
  body_path?: string;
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

export type RetrievalLane = NonNullable<LocalSearchHit['retrieval_family']>;
