import { fitAiAnswer, replyChars, type AiAnswer } from './aiAnswer.js';
import { formatToolResponse, type CallToolResult } from './response.js';

type Fields = Record<string, unknown>;

// What a tool answers is read by a model and stays in its context. This keeps what a next step can use and drops
// identifiers given twice, offsets, hashes and figures about how the answer was made.
// SURF_RESPONSE_DETAILS=true returns everything, for programs that store the answers.
const details = (): boolean => process.env.SURF_RESPONSE_DETAILS?.toLowerCase() === 'true';
const object = (value: unknown): Fields => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
const list = (value: unknown): Fields[] => Array.isArray(value) ? value.map(object) : [];
const empty = (value: unknown): boolean => value === undefined || value === null || value === false || value === 0 || value === ''
  || (typeof value === 'object' && !Object.keys(value).length);

function without(row: Fields, names: string[]): Fields {
  const out = { ...row };
  for (const name of names) delete out[name];
  return out;
}

const pick = (row: Fields, names: string[]): Fields => Object.fromEntries(names.filter(name => !empty(row[name])).map(name => [name, row[name]]));
const samePage = (left: unknown, right: unknown): boolean => {
  const plain = (value: unknown) => String(value).replace(/^https?:\/\/(www\.)?/i, '').replace(/[#?].*$/, '').replace(/\/+$/, '').toLowerCase();
  return plain(left) === plain(right);
};

const ROW_NOISE = ['captured_hash', 'captured_length', 'captured_at', 'body_expires_at', 'evidence_ranges', 'evidence_spans', 'score',
  'retrieval_families', 'length', 'source_length', 'keywords', 'subject', 'creator', 'producer', 'created_at', 'modified_at', 'language', 'fresh_web'];

export function leanRow<T extends object>(value: T, oneProject: boolean): T {
  if (details()) return value;
  const row = without(value as Fields, ROW_NOISE);
  if (row.document_id === row.record_id) delete row.document_id;
  if (row.body_handle === (row.record_id ?? row.document_id)) delete row.body_handle;
  if (row.index_freshness === 'current') delete row.index_freshness;
  if (oneProject) delete row.project_ids;
  if (!row.content) delete row.truncated;
  if (row.canonical_url && samePage(row.canonical_url, row.url)) delete row.canonical_url;
  return row as T;
}

const META_NOISE = ['provider', 'browser_engine', 'cache', 'strategy', 'fusion', 'reranker', 'retrieval_mode', 'retrieval_lanes', 'research_rounds',
  'response_format', 'response_budget_bytes', 'response_budget_policy', 'response_result_bytes', 'live_web_used', 'browser_used', 'searchapi_used',
  'captured', 'grouped', 'query_count', 'query_variants', 'query_execution', 'graph_project_count', 'completed_lanes', 'timings', 'candidate_counts', 'truncated'];

function leanMeta(value: unknown, input: { request_id?: string; include_project_ids?: string[]; all_projects?: boolean }): Fields {
  const { evidence, response, extraction, ...rest } = object(value);
  const meta = without(rest, META_NOISE), partial = meta.partial === true || meta.incomplete_reason;
  // The caller knows its own request ID; it needs one only to look up an answer that is not finished.
  if (!partial) delete meta.request_id;
  if (!input.all_projects && !input.include_project_ids?.length) delete meta.project_ids;
  meta.omitted_results ??= object(response).omitted_results;
  meta.extraction = pick(object(extraction), ['failed', 'skipped', 'remaining_url_count', 'remaining_urls']);
  // Only questions that need another step.
  const open = list(object(evidence).questions).filter(row => row.status !== 'sources_found' || row.quality_issues || row.extraction_failed_count)
    .map(row => pick({ ...row, query_index: String(row.query_index) }, ['query_index', 'status', 'quality_issues', 'extraction_failed_count', 'next_step']))
    .map(row => ({ ...row, query_index: Number(row.query_index) }));
  meta.evidence = open.length ? { questions: open } : undefined;
  return Object.fromEntries(Object.entries(meta).filter(([, entry]) => !empty(entry)));
}

const usable = (result: CallToolResult): result is CallToolResult & { structuredContent: Fields } => !details() && !result.isError && Boolean(result.structuredContent);
const answer = (data: Fields): CallToolResult => formatToolResponse(Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)));

// `search`, `search_parallel` and `project_memory_search`.
export function leanSearch(result: CallToolResult, input: { request_id?: string; include_project_ids?: string[]; all_projects?: boolean }): CallToolResult {
  if (!usable(result)) return result;
  const { elapsed_ms: _elapsed, query: _query, results, groups, meta, ai_answer, ...data } = result.structuredContent;
  const oneProject = !input.all_projects && !input.include_project_ids?.length;
  const rows = (value: unknown) => list(value).map(row => leanRow(row, oneProject));
  const nested = list(results).some(row => Array.isArray(row.results)), chars = replyChars(nested ? list(results).length : 1);
  const answered = (value: unknown) => value ? { ai_answer: fitAiAnswer(value as AiAnswer, chars) } : {};
  const group = (value: Fields): Fields => {
    const { results: found, ai_answer: own, ...about } = without(value, ['provider', 'elapsed_ms', 'timings', 'candidate_counts', 'result_bytes', 'truncated', 'request_id']);
    return { ...Object.fromEntries(Object.entries(about).filter(([name, entry]) => name === 'query' || !empty(entry))), ...answered(own), results: rows(found) };
  };
  const left = leanMeta(meta, input);
  return answer({ ...data, ...answered(ai_answer), ...(results ? { results: nested ? list(results).map(group) : rows(results) } : {}),
    ...(groups ? { groups: list(groups).map(row => without(group(row), ['query'])) } : {}), ...(empty(left) ? {} : { meta: left }) });
}

// `extract`: the text itself is what was asked for, so only the figures around it go.
export function leanExtract(result: CallToolResult, mode = 'full'): CallToolResult {
  if (!usable(result) || mode === 'metadata') return result;
  const { evidence_spans: spans, ...row } = without(result.structuredContent, ['elapsed_ms', 'body_expires_at', 'captured_length', 'length', 'creator', 'producer', 'created_at', 'modified_at']);
  if (row.canonical_url && samePage(row.canonical_url, row.url)) delete row.canonical_url;
  // The text says it better than the description that the page gives of itself.
  if (row.content) for (const name of ['description', 'excerpt', 'extraction_provenance', 'content_format']) delete row[name];
  if (empty(row.meta)) delete row.meta;
  return answer({ ...row, ...(Array.isArray(spans) ? { evidence_ranges: list(spans).map(({ start, end }) => [start, end]) } : {}) });
}

const PROJECT_NOISE = ['active_code_snapshot_id', 'active_source_snapshot_id', 'active_graph_projection_id', 'active_graph_dirty_at', 'graph_dirty_at',
  'function_cards_snapshot_id', 'code_prune_pending', 'project_profile_revision_id', 'created_at'];

function leanRecord(value: Fields): Fields {
  if (!value.asset || !value.revision) return value;
  const asset = object(value.asset), revision = object(value.revision);
  const kept = (row: Fields, names: string[]) => Object.fromEntries(Object.entries(without(row, names)).filter(([, entry]) => !Array.isArray(entry) || entry.length));
  return { ...value, asset: kept(asset, asset.current_revision_id === revision.revision_id ? ['current_revision_id'] : []),
    revision: kept(revision, ['asset_id', 'project_id', 'kind', 'body_blob_id', 'artifact_manifest_id']),
    ...(object(value.artifact_span).total === 0 ? { artifact_span: undefined } : {}) };
}

// What a writer needs next: the record, its revision, whether the text arrived, and the index job.
function leanReceipt(value: unknown): Fields {
  const receipt = object(value);
  if (!receipt.record_id) return receipt;
  return Object.fromEntries(Object.entries(without(receipt, ['request_hash', 'operation_id', 'idempotency_key', 'project_id', 'committed_at', 'previous_revision_id',
    'previous_revision', 'stored_fields', 'readback', 'applied_this_request', ...(receipt.changed === true ? ['changed'] : []),
    ...(receipt.body_bytes_received === receipt.body_bytes_stored ? ['body_bytes_received'] : []),
    ...(receipt.artifact_references_received === receipt.artifact_references_stored ? ['artifact_references_received', 'artifact_references_stored'] : [])]))
    .filter(([name, entry]) => name === 'changed' || !empty(entry)));
}

// `project_memory`: reads of projects and records, and receipts of writes.
export function leanProjectMemory(result: CallToolResult, input: { action?: string; detail_level?: string }): CallToolResult {
  if (!usable(result) || input.detail_level === 'full') return result;
  const data = result.structuredContent;
  if (input.action === 'show' && Array.isArray(data.projects)) {
    return answer({ ...data, projects: list(data.projects).map(row => ({
      ...pick(row, ['project_id', 'name', 'updated_at']), ...(row.status === 'active' ? {} : { status: row.status }),
      ...(row.purpose ? { purpose: String(row.purpose).slice(0, 200) } : {}),
    })) });
  }
  if (input.action === 'show' && data.project) return answer({ ...data, project: without(object(data.project), PROJECT_NOISE) });
  if (input.action === 'get' && data.record) return answer({ ...data, record: leanRecord(object(data.record)) });
  if (input.action === 'get_batch' && Array.isArray(data.records)) {
    return answer({ ...data, records: list(data.records).map(row => row.record ? { ...row, record: leanRecord(object(row.record)) } : row) });
  }
  if (data.receipt) return answer({ ...data, receipt: leanReceipt(data.receipt) });
  if (input.action === 'record_batch' && Array.isArray(data.results)) {
    return answer({ ...data, results: list(data.results).map(row => row.receipt ? { ...row, receipt: leanReceipt(row.receipt) } : row) });
  }
  if (input.action === 'context' && data.context) {
    const context = object(data.context);
    return answer({ ...data, context: { ...context, ...(context.project ? { counts: without(object(context.counts), ['project']) } : {}) } });
  }
  return result;
}
