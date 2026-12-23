import { afterEach, describe, expect, it, vi } from 'vitest';
import { leanExtract, leanProjectMemory, leanSearch } from '../src/leanResponse.js';
import { formatToolResponse } from '../src/response.js';
import { projectMemorySearchTool } from '../src/research/tools.js';

const data = (result: ReturnType<typeof formatToolResponse>) => result.structuredContent as Record<string, any>;

describe('answers without figures a reader cannot use', () => {
  afterEach(() => vi.unstubAllEnvs());
  const web = { title: 'Page', url: 'https://www.example.com/a/', description: 'text', body_handle: 'handle', extraction_quality: 'full_text',
    canonical_url: 'http://example.com/a#top', captured_hash: 'h', captured_length: 9, evidence_ranges: [[0, 4]], keywords: ['k'], producer: 'p', truncated: true };
  const question = { query_index: 0, status: 'sources_found', source_count: 1, extracted_count: 1, lexical_matches: 1, lexical_terms: 2, next_step: 'inspect_evidence' };

  it('keeps the text, the address and the handle of a web result', () => {
    const answer = data(leanSearch(formatToolResponse({ query: 'q', results: [web], elapsed_ms: 5, memory: 'saved', meta: { provider: 'browser', response: { omitted_results: 0 },
      extraction: { mode: 'abstract', failed: 0, remaining_urls: [] }, evidence: { answerability: 'not_assessed', questions: [question] } } }), {}));
    expect(answer).toEqual({ results: [{ title: 'Page', url: 'https://www.example.com/a/', description: 'text', body_handle: 'handle', extraction_quality: 'full_text' }], memory: 'saved' });
  });

  it('keeps everything that asks for another step', () => {
    const answer = data(leanSearch(formatToolResponse({ results: [
      { query: 'one', results: [{ ...web, canonical_url: 'https://example.org/original' }], provider: 'browser', dropped: 0 },
      { query: 'two', results: [], degraded_reasons: ['captcha'], error: 'blocked' }],
    meta: { response: { omitted_results: 3 }, extraction: { failed: 1, succeeded: 4, remaining_urls: ['https://example.com/b'], remaining_url_count: 1 }, notice: 'n', search_hint: 's',
      degraded_lanes: ['vector'], partial: true, request_id: 'r', evidence: { questions: [question, { ...question, query_index: 1, status: 'degraded', next_step: 'resolve_sources' }] } } }), {}));
    expect(answer.results[0]).toEqual({ query: 'one', results: [expect.objectContaining({ canonical_url: 'https://example.org/original' })] });
    expect(answer.results[1]).toEqual({ query: 'two', results: [], degraded_reasons: ['captcha'], error: 'blocked' });
    expect(answer.meta).toEqual({ omitted_results: 3, extraction: { failed: 1, remaining_url_count: 1, remaining_urls: ['https://example.com/b'] }, notice: 'n', search_hint: 's',
      degraded_lanes: ['vector'], partial: true, request_id: 'r', evidence: { questions: [{ query_index: 1, status: 'degraded', next_step: 'resolve_sources' }] } });
  });

  it('names the project of a stored result only when several were searched', () => {
    const stored = { title: 'Note', url: 'surf://note', description: 'text', document_id: 'd', record_id: 'd', body_handle: 'd', index_freshness: 'current', project_ids: ['p'], score: 1 };
    expect(data(leanSearch(formatToolResponse({ results: [stored] }), {})).results).toEqual([{ title: 'Note', url: 'surf://note', description: 'text', record_id: 'd' }]);
    const several = data(leanSearch(formatToolResponse({ results: [{ ...stored, record_id: 'r', index_freshness: 'stale' }] }), { all_projects: true })).results[0];
    expect(several).toMatchObject({ document_id: 'd', record_id: 'r', body_handle: 'd', index_freshness: 'stale', project_ids: ['p'] });
  });

  it('gives the passages of a page as pairs that the next read accepts', () => {
    const page = { url: 'https://example.com/a', content: 'body', captured_hash: 'h', evidence_spans: [{ start: 1, end: 4 }], producer: 'p', body_expires_at: 'x' };
    expect(data(leanExtract(formatToolResponse(page)))).toEqual({ url: page.url, content: 'body', captured_hash: 'h', evidence_ranges: [[1, 4]] });
    expect(data(leanExtract(formatToolResponse(page), 'metadata'))).toEqual(page);
  });

  it('lists projects by name and purpose, and records without repeated ids', () => {
    const project = { project_id: 'p', name: 'P', status: 'active', purpose: 'x'.repeat(300), graph_dirty_at: 'g', user_constraints: ['c'] };
    expect(data(leanProjectMemory(formatToolResponse({ projects: [project] }), { action: 'show' })).projects).toEqual([{ project_id: 'p', name: 'P', purpose: 'x'.repeat(200) }]);
    expect(data(leanProjectMemory(formatToolResponse({ project }), { action: 'show' })).project).toMatchObject({ user_constraints: ['c'] });
    const record = { asset: { asset_id: 'a', current_revision_id: 'a:v1', aliases: [] }, revision: { revision_id: 'a:v1', asset_id: 'a', revision: 1, evidence_ids: ['e'], missing_fields: [] }, body: 'text' };
    expect(data(leanProjectMemory(formatToolResponse({ record }), { action: 'get' })).record).toEqual({ asset: { asset_id: 'a' }, revision: { revision_id: 'a:v1', revision: 1, evidence_ids: ['e'] }, body: 'text' });
  });

  it('keeps of a write receipt what the next step needs', () => {
    const receipt = { record_id: 'r', revision_id: 'r:v2', revision: 2, previous_revision: 1, request_hash: 'h', idempotency_key: 'k', changed: true, truncated: false, omitted_fields: [],
      body_bytes_received: 9, body_bytes_stored: 9, artifact_references_received: 2, artifact_references_stored: 1, index_job_id: 'j', index_state: 'queued' };
    expect(data(leanProjectMemory(formatToolResponse({ receipt }), { action: 'record' })).receipt).toEqual({ record_id: 'r', revision_id: 'r:v2', revision: 2, body_bytes_stored: 9,
      artifact_references_received: 2, artifact_references_stored: 1, index_job_id: 'j', index_state: 'queued' });
    expect(data(leanProjectMemory(formatToolResponse({ results: [{ index: 0, status: 'failed', error: 'e' }, { index: 1, receipt: { ...receipt, changed: false } }] }), { action: 'record_batch' })).results)
      .toEqual([{ index: 0, status: 'failed', error: 'e' }, { index: 1, receipt: expect.objectContaining({ changed: false }) }]);
  });

  it('returns errors and, when asked to, all details unchanged', () => {
    const error = formatToolResponse(null, { code: 'INTERNAL', message: 'm', retryable: false });
    expect(leanSearch(error, {})).toBe(error);
    vi.stubEnv('SURF_RESPONSE_DETAILS', 'true');
    const full = formatToolResponse({ results: [web], elapsed_ms: 5 });
    expect(leanSearch(full, {})).toBe(full);
    expect(leanExtract(full)).toBe(full);
  });

  it('shortens long texts before it leaves out a stored result', async () => {
    const results = Array.from({ length: 10 }, (_, n) => ({ title: `저장된 글 ${n}`, url: `surf://${n}`, description: '', content: Array.from({ length: 80 }, (_, line) => `${n}번 글의 문장 ${line}번입니다.`).join('\n'), document_id: `d${n}`, project_ids: ['p'], source_family: 'document' }));
    const service = { status: () => ({ vector: 'on', root: '' }), searchBatch: async () => ({ results, queries: ['q'], degraded_lanes: [], completed_lanes: [] }) };
    const answer = data(await projectMemorySearchTool({ project_id: 'p', query: '문장', response_budget_bytes: 5_000 }, service as never));
    expect(answer.results).toHaveLength(10);
    expect(Buffer.byteLength(JSON.stringify(answer.results))).toBeLessThanOrEqual(5_000);
  });
});
