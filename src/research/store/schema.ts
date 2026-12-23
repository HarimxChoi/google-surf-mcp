import { createHash } from 'node:crypto';
import type { OntologyTermRecord } from '../contracts.js';

export const SCHEMA = `
DEFINE TABLE IF NOT EXISTS project SCHEMALESS;
DEFINE TABLE IF NOT EXISTS document_source_map SCHEMALESS;
DEFINE TABLE IF NOT EXISTS catalog_asset SCHEMALESS;
DEFINE TABLE IF NOT EXISTS catalog_revision SCHEMALESS;
DEFINE TABLE IF NOT EXISTS catalog_event SCHEMALESS;
DEFINE TABLE IF NOT EXISTS content_blob SCHEMALESS;
DEFINE TABLE IF NOT EXISTS content_blob_chunk SCHEMALESS;
DEFINE TABLE IF NOT EXISTS artifact_manifest SCHEMALESS;
DEFINE TABLE IF NOT EXISTS artifact_record SCHEMALESS;
DEFINE TABLE IF NOT EXISTS artifact_location_observation SCHEMALESS;
DEFINE TABLE IF NOT EXISTS operation_receipt SCHEMALESS;
DEFINE TABLE IF NOT EXISTS knowledge_write_receipt SCHEMALESS;
DEFINE TABLE IF NOT EXISTS catalog_migration_journal SCHEMALESS;
DEFINE TABLE IF NOT EXISTS catalog_alias SCHEMALESS;
DEFINE TABLE IF NOT EXISTS memory_session SCHEMALESS;
DEFINE TABLE IF NOT EXISTS intent_revision SCHEMALESS;
DEFINE TABLE IF NOT EXISTS plan_revision SCHEMALESS;
DEFINE TABLE IF NOT EXISTS experiment_run SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS decision SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS ontology_term SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS evidence SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS assertion SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS assertion_correction SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS entity SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS entity_alias SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS entity_operation SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS knowledge_job SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS graph_projection SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS graph_search_node SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS code_symbol SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS code_relation SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS document SCHEMALESS;
DEFINE TABLE IF NOT EXISTS project_document SCHEMALESS;
DEFINE TABLE IF NOT EXISTS chunk SCHEMALESS;
DEFINE TABLE IF NOT EXISTS search_event SCHEMALESS;
DEFINE TABLE IF NOT EXISTS metadata_observation SCHEMALESS;
DEFINE TABLE IF NOT EXISTS project_source_snapshot SCHEMALESS;
DEFINE TABLE IF NOT EXISTS project_source_entry SCHEMALESS;
DEFINE TABLE IF NOT EXISTS project_source_change SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS source_body SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS retrieval_exact SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS retrieval_vector SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS retrieval_item SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS retrieval_generation SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS embedding_cache SCHEMALESS;
DEFINE ANALYZER IF NOT EXISTS research_text TOKENIZERS blank,class,camel FILTERS lowercase;
DEFINE INDEX IF NOT EXISTS catalog_asset_project ON TABLE catalog_asset FIELDS project_id, kind;
DEFINE INDEX IF NOT EXISTS catalog_revision_asset ON TABLE catalog_revision FIELDS asset_id, revision;
DEFINE INDEX IF NOT EXISTS catalog_event_project ON TABLE catalog_event FIELDS project_id, recorded_at;
DEFINE INDEX IF NOT EXISTS artifact_manifest_hash ON TABLE artifact_manifest FIELDS manifest_id UNIQUE;
DEFINE INDEX IF NOT EXISTS artifact_record_project ON TABLE artifact_record FIELDS project_id, artifact_id;
DEFINE INDEX IF NOT EXISTS artifact_location_project ON TABLE artifact_location_observation FIELDS project_id, artifact_id;
DEFINE INDEX IF NOT EXISTS operation_idempotency ON TABLE operation_receipt FIELDS project_id, idempotency_key UNIQUE;
DEFINE INDEX IF NOT EXISTS catalog_alias_lookup ON TABLE catalog_alias FIELDS project_id, alias UNIQUE;
DEFINE INDEX IF NOT EXISTS chunk_document ON TABLE chunk FIELDS document_id, chunk_set_id;
DEFINE INDEX IF NOT EXISTS membership_project ON TABLE project_document FIELDS project_id;
DEFINE INDEX IF NOT EXISTS event_project ON TABLE search_event FIELDS project_id;
DEFINE INDEX IF NOT EXISTS plan_project ON TABLE plan_revision FIELDS project_id;
DEFINE INDEX IF NOT EXISTS experiment_project ON TABLE experiment_run FIELDS project_id;
DEFINE INDEX IF NOT EXISTS session_project ON TABLE memory_session FIELDS project_id;
DEFINE INDEX IF NOT EXISTS session_host ON TABLE memory_session FIELDS project_id, host_session_id;
DEFINE INDEX IF NOT EXISTS intent_session ON TABLE intent_revision FIELDS memory_handle;
  DEFINE INDEX IF NOT EXISTS decision_project ON TABLE decision FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS ontology_project ON TABLE ontology_term FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS evidence_project ON TABLE evidence FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS assertion_project ON TABLE assertion FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS assertion_subject ON TABLE assertion FIELDS project_id, subject;
  DEFINE INDEX IF NOT EXISTS correction_project ON TABLE assertion_correction FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS entity_project ON TABLE entity FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS entity_name ON TABLE entity FIELDS project_id, normalized_name;
  DEFINE INDEX IF NOT EXISTS alias_project ON TABLE entity_alias FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS alias_name ON TABLE entity_alias FIELDS project_id, normalized_alias;
  DEFINE INDEX IF NOT EXISTS entity_operation_project ON TABLE entity_operation FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS job_project ON TABLE knowledge_job FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS job_latest ON TABLE knowledge_job FIELDS project_id, kind, updated_at;
  DEFINE INDEX IF NOT EXISTS job_status ON TABLE knowledge_job FIELDS status;
  DEFINE INDEX IF NOT EXISTS job_key_unique ON TABLE knowledge_job FIELDS job_key UNIQUE;
  DEFINE INDEX IF NOT EXISTS graph_search_project ON TABLE graph_search_node FIELDS project_id, projection_id;
  DEFINE INDEX IF NOT EXISTS code_symbol_project ON TABLE code_symbol FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS code_symbol_source ON TABLE code_symbol FIELDS project_id, source_entry_id;
  DEFINE TABLE IF NOT EXISTS code_card SCHEMALESS;
  DEFINE INDEX IF NOT EXISTS code_card_snapshot ON TABLE code_card FIELDS project_id, snapshot_id;
  DEFINE INDEX IF NOT EXISTS code_symbol_snapshot ON TABLE code_symbol FIELDS project_id, snapshot_id;
  DEFINE INDEX IF NOT EXISTS code_relation_project ON TABLE code_relation FIELDS project_id;
  DEFINE INDEX IF NOT EXISTS code_relation_snapshot ON TABLE code_relation FIELDS project_id, snapshot_id;
DEFINE INDEX IF NOT EXISTS source_entry_project ON TABLE project_source_entry FIELDS project_id;
DEFINE INDEX IF NOT EXISTS source_entry_snapshot ON TABLE project_source_entry FIELDS snapshot_id;
DEFINE INDEX IF NOT EXISTS source_entry_hash ON TABLE project_source_entry FIELDS content_hash;
  DEFINE INDEX IF NOT EXISTS source_change_snapshot ON TABLE project_source_change FIELDS snapshot_id;
  DEFINE INDEX IF NOT EXISTS retrieval_exact_term ON TABLE retrieval_exact FIELDS project_id, normalized_term;
  DEFINE INDEX IF NOT EXISTS retrieval_exact_item ON TABLE retrieval_exact FIELDS project_id, item_id;
  DEFINE INDEX IF NOT EXISTS retrieval_vector_project ON TABLE retrieval_vector FIELDS project_id, embedding_model;
  DEFINE INDEX IF NOT EXISTS retrieval_item_project ON TABLE retrieval_item FIELDS project_id, source_family;
  DEFINE INDEX IF NOT EXISTS embedding_cache_key ON TABLE embedding_cache FIELDS cache_key UNIQUE;
`;

export const HNSW_SCHEMA = `DEFINE INDEX IF NOT EXISTS retrieval_vector_embedding ON TABLE retrieval_vector FIELDS embedding HNSW DIMENSION 384 TYPE F32 DIST COSINE;`;
// Only for searches inside the database. Fast search keeps its own indexes in memory and needs neither these nor graph_search_node.
export const TEXT_INDEXES = [['chunk_text', 'chunk'], ['source_body_text', 'source_body'], ['graph_search_text', 'graph_search_node']];

export const CORE_ONTOLOGY: OntologyTermRecord[] = [
  ['entity_type', 'paper', ['publication', 'article', 'preprint']],
  ['entity_type', 'repo', ['repository', 'codebase', 'software']],
  ['entity_type', 'web', ['web result', 'web page', 'website']],
  ['entity_type', 'project', ['research project']],
  ['entity_type', 'document', ['extracted document', 'source document']],
  ['entity_type', 'source_snapshot', ['source revision', 'inventory snapshot']],
  ['entity_type', 'source_file', ['file', 'code file']],
  ['entity_type', 'directory', ['source directory', 'root']],
  ['entity_type', 'code_symbol', ['function', 'class', 'method']],
  ['entity_type', 'code_dependency', ['module', 'library', 'header']],
  ['entity_type', 'session', ['research session']],
  ['entity_type', 'intent', ['session intent']],
  ['entity_type', 'plan', ['research plan', 'plan revision']],
  ['entity_type', 'experiment', ['experiment run', 'evaluation']],
  ['entity_type', 'decision', ['research decision']],
  ['entity_type', 'evidence', ['source evidence']],
  ['entity_type', 'assertion', ['claim', 'fact']],
  ['relation', 'authors', ['authored by']],
  ['relation', 'published_in', ['venue']],
  ['relation', 'publication_year', ['year']],
  ['relation', 'doi', ['digital object identifier']],
  ['relation', 'subject', ['topic']],
  ['relation', 'keywords', ['key terms']],
  ['relation', 'publication_date', ['published at']],
  ['relation', 'page_count', ['pages']],
  ['relation', 'contains', ['contains source']],
  ['relation', 'defines', ['defines symbol']],
  ['relation', 'calls', ['calls symbol']],
  ['relation', 'imports', ['imports dependency']],
  ['relation', 'derived_from', ['derived from source']],
  ['relation', 'supported_by', ['supported by evidence']],
  ['relation', 'supersedes', ['revises', 'replaces']],
  ['relation', 'uses_plan', ['follows plan']],
  ['relation', 'based_on', ['based on experiment']],
  ['relation', 'decides', ['decision about']],
].map(([kind, name, aliases]) => ({
  term_id: createHash('sha256').update(`core\0${kind}\0${name}\0${1}`).digest('hex').slice(0, 24),
  kind: kind as OntologyTermRecord['kind'],
  name: name as string,
  aliases: aliases as string[],
  version: 1,
  status: 'active',
  created_at: '2026-08-26T00:00:00.000Z',
}));
