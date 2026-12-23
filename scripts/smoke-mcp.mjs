#!/usr/bin/env node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

function assertPortableToolSchemas(tools) {
  const visit = (value, path) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.items) || 'prefixItems' in value) {
      throw new Error(`Tuple-form tool schema is not portable: ${path}`);
    }
    for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`);
  };
  for (const tool of tools) {
    visit(tool.inputSchema, `${tool.name}.inputSchema`);
    visit(tool.outputSchema, `${tool.name}.outputSchema`);
  }
  const ranges = tools.find(tool => tool.name === 'extract')?.inputSchema.properties.exclude_ranges;
  const queryDescription = tools.find(tool => tool.name === 'extract')?.inputSchema.properties.query?.description ?? '';
  if (!queryDescription.includes('identifiers, numeric values, signs, units, and version constraints')) {
    throw new Error('extract query preservation guidance missing');
  }
  if (ranges?.maxItems !== 16 || ranges.items?.minItems !== 2 || ranges.items?.maxItems !== 2
    || ranges.items?.items?.type !== 'integer' || ranges.items.items.minimum !== 0) {
    throw new Error('extract compact range schema contract mismatch');
  }
  for (const name of ['search', 'search_parallel']) {
    const output = tools.find(tool => tool.name === name)?.outputSchema;
    const scope = name === 'search' ? output?.properties?.site_scope
      : output?.properties?.results?.items?.properties?.site_scope;
    if (scope?.properties?.path?.type !== 'string' || scope.required?.includes('path')) {
      throw new Error(`${name} optional site_scope.path schema contract mismatch`);
    }
  }
}

const root = mkdtempSync(join(tmpdir(), 'surf-mcp-smoke-'));
const source = mkdtempSync(join(tmpdir(), 'surf-mcp-source-'));
mkdirSync(join(source, 'src'));
writeFileSync(join(source, 'src', 'probe.ts'), 'export const smoke_index_token = 1;');
const baseEnv = {
  SURF_CLOUD_MODE: 'true',
  SURF_SEARCH_PROVIDER: 'searchapi',
  SURF_SCHOLAR_PROVIDER: 'searchapi',
  SURF_RESEARCH_VECTOR_MODEL: 'off',
  SURF_RESEARCH_BROKER_IDLE_MS: '1000',
  SEARCH_API: 'fixture-only-not-a-real-key',
  SURF_PROFILE_ROOT: join(root, 'profiles'),
  SURF_CACHE_ROOT: join(root, 'cache'),
};
const offClient = new Client({ name: 'google-surf-smoke-off', version: '1.0.0' });
const offTransport = new StdioClientTransport({
  command: process.execPath,
  args: ['--import', './test/fixtures/searchapi-smoke.mjs', 'build/cli.js'],
  cwd: process.cwd(),
  env: { ...baseEnv, SURF_RESEARCH: 'false' },
  stderr: 'pipe',
});
try {
  await offClient.connect(offTransport);
  const routing = offClient.getInstructions() ?? '';
  for (const phrase of ['known public URL -> extract', 'indexed local knowledge -> project_memory_search',
    'BM25/RRF without E5', 'CPU LiteParse OCR', 'aggregate, not top-k hits']) {
    if (!routing.includes(phrase)) throw new Error(`server routing instructions missing: ${phrase}`);
  }
  const listed = await offClient.listTools();
  assertPortableToolSchemas(listed.tools);
  const names = listed.tools.map((tool) => tool.name).sort();
  const expected = [
    'extract', 'health', 'scholar_search', 'search', 'search_parallel',
  ].sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error('research-off tool list mismatch');
  }
  const descriptions = new Map(listed.tools.map((tool) => [tool.name, tool.description ?? '']));
  const requiredDescriptions = {
    search: 'PRIMARY SINGLE-QUERY LIVE DISCOVERY AND CONTENT INGESTION TOOL',
    search_parallel: 'PRIMARY MULTI-QUERY LIVE DISCOVERY AND CONTENT INGESTION TOOL',
    extract: 'SECONDARY KNOWN-URL CONTENT EXTRACTION TOOL',
    scholar_search: 'Do not use',
  };
  for (const [name, phrase] of Object.entries(requiredDescriptions)) {
    if (!descriptions.get(name)?.includes(phrase)) {
      throw new Error(`${name} routing description mismatch`);
    }
  }
  if (!descriptions.get('extract')?.includes('PDF OCR targets only pages flagged as needing it')) {
    throw new Error('extract selective OCR routing description mismatch');
  }
  const expectedTitles = {
    search: 'Web Search and Extract',
    search_parallel: 'Parallel Web Search and Extract',
    extract: 'Known URL Extract',
  };
  for (const [name, title] of Object.entries(expectedTitles)) {
    if (listed.tools.find((tool) => tool.name === name)?.title !== title) {
      throw new Error(`${name} routing title mismatch`);
    }
  }
  for (const name of ['search', 'search_parallel']) {
    const description = descriptions.get(name) ?? '';
    for (const phrase of [
      'set extract_mode=abstract or full in this call',
      'Select extract_mode=full, not abstract',
      'Do not download public PDFs, clone repositories, or invoke local parsers first',
      'Use extract separately only when the exact public URL is already known',
      'editing, building, testing, or full Git history',
    ]) {
      if (!description.includes(phrase)) throw new Error(`${name} routing hierarchy mismatch`);
    }
  }
  const extractDescription = descriptions.get('extract') ?? '';
  for (const phrase of [
    'no new web discovery is required',
    'use search or search_parallel with extract_mode instead',
    'Local PDF tools are for local files, forms, OCR recovery, or visual layout inspection',
  ]) {
    if (!extractDescription.includes(phrase)) throw new Error('extract routing hierarchy mismatch');
  }
  for (const name of ['search', 'search_parallel']) {
    const description = listed.tools.find((tool) => tool.name === name)?.description ?? '';
    const properties = listed.tools.find((tool) => tool.name === name)?.inputSchema?.properties ?? {};
    if (!('extract_mode' in properties) || 'project_id' in properties || 'retrieval_mode' in properties) {
      throw new Error(`${name} default schema mismatch`);
    }
    if (properties.max_chars?.maximum !== 50_000) {
      throw new Error(`${name} extraction limit mismatch`);
    }
    if (properties.limit?.minimum !== 1 || properties.limit?.maximum !== 20) {
      throw new Error(`${name} result limit contract mismatch`);
    }
    const expectedExtractMax = name === 'search_parallel' ? 20 : 10;
    const expectedResponseDefault = 'summary';
    if (properties.extract_limit?.minimum !== 1
      || properties.extract_limit?.maximum !== expectedExtractMax
      || (name === 'search' && properties.extract_limit?.default !== 5)
      || properties.response_content?.default !== expectedResponseDefault
      || !description.includes(name === 'search_parallel'
        ? 'extract_limit accepts 1-20 with default 12 for abstract, and 1-10 with default 10 for full'
        : 'extract_limit accepts integers from 1 to 10')) {
      throw new Error(`${name} extract_limit contract mismatch`);
    }
  }
  const parallel = listed.tools.find((tool) => tool.name === 'search_parallel');
  if (parallel?.inputSchema?.properties?.research_goal?.maxLength !== 400) {
    throw new Error('search_parallel research goal contract missing');
  }
  if (parallel?.inputSchema?.properties?.queries?.minItems !== 2
    || parallel?.inputSchema?.properties?.queries?.maxItems !== 12) {
    throw new Error('search_parallel query count contract mismatch');
  }
  const invalidLimit = await offClient.callTool({
    name: 'search_parallel',
    arguments: { queries: ['one', 'two'], extract_mode: 'full', extract_limit: 11 },
  });
  const invalidLimitText = invalidLimit.content
    .filter((entry) => entry.type === 'text')
    .map((entry) => entry.text)
    .join('\n');
  if (!invalidLimit.isError || !invalidLimitText.includes(
    'extract_limit must be an integer between 1 and 10 for full parallel; received 11',
  )) throw new Error('search_parallel extract_limit error contract mismatch');
  for (const exclude_ranges of [[[0]], [[0, 1, 2]], [[-1, 1]], [[1, 1]], [[2, 1]],
    Array.from({ length: 17 }, () => [0, 1])]) {
    const invalid = await offClient.callTool({ name: 'extract', arguments: {
      url: 'https://example.org/source', exclude_ranges,
    } });
    if (!invalid.isError || !JSON.stringify(invalid.content).includes('Invalid arguments')) {
      throw new Error('extract compact range runtime validation mismatch');
    }
  }
  const evidence = await offClient.callTool({ name: 'search_parallel', arguments: {
    queries: ['booking setup', 'fixture-failure', 'fixture-empty'], research_goal: 'Compare booking setup and limitations',
    limit: 2, extract_mode: 'none',
  } });
  const states = evidence.structuredContent?.meta?.evidence?.questions;
  if (evidence.isError || states?.[0]?.status !== 'sources_found'
    || states?.[1]?.status !== 'degraded' || states?.[2]?.status !== 'empty'
    || evidence.structuredContent?.meta?.evidence?.answerability !== 'not_assessed') {
    throw new Error(`research-off evidence routing failed: ${JSON.stringify(evidence.structuredContent)}`);
  }
  const scoped = await offClient.callTool({ name: 'search_parallel', arguments: {
    queries: ['site:example.org booking', 'site:outside.test booking', 'site:example.org/docs booking'], limit: 2, extract_mode: 'none',
  } });
  const scopedGroups = scoped.structuredContent?.results;
  if (scoped.isError || scopedGroups?.[0]?.results?.length !== 1
    || scopedGroups?.[1]?.results?.length !== 0
    || scopedGroups?.[1]?.site_scope?.domain !== 'outside.test'
    || scopedGroups?.[1]?.site_scope?.removed !== 1
    || scopedGroups?.[2]?.results?.length !== 0 || scopedGroups?.[2]?.site_scope?.path !== '/docs') {
    throw new Error('search_parallel site_scope output contract mismatch');
  }
  const scopedSingle = await offClient.callTool({ name: 'search', arguments: {
    query: 'site:outside.test/docs booking', limit: 2, extract_mode: 'none',
  } });
  if (scopedSingle.isError || scopedSingle.structuredContent?.results?.length !== 0
    || scopedSingle.structuredContent?.site_scope?.domain !== 'outside.test'
    || scopedSingle.structuredContent?.site_scope?.path !== '/docs'
    || !scopedSingle.structuredContent?.degraded_reasons?.includes('site_scope_mismatch')) {
    throw new Error('search site_scope output contract mismatch');
  }
} finally {
  await offTransport.close();
}
const client = new Client({ name: 'google-surf-smoke', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['--import', './test/fixtures/searchapi-smoke.mjs', 'build/cli.js'],
  cwd: process.cwd(),
  env: {
    ...baseEnv,
    SURF_RESEARCH_ROOT: root,
  },
  stderr: 'pipe',
});

try {
  await client.connect(transport);
  const listed = await client.listTools();
  assertPortableToolSchemas(listed.tools);
  const names = listed.tools.map((tool) => tool.name).sort();
  const expected = [
    'extract', 'health', 'project_memory', 'project_memory_search', 'scholar_search',
    'search', 'search_parallel',
  ].sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) throw new Error('tool list mismatch');
  for (const name of ['search', 'search_parallel']) {
    const properties = listed.tools.find((tool) => tool.name === name)?.inputSchema?.properties ?? {};
    if (!('extract_mode' in properties) || !('project_id' in properties) || 'retrieval_mode' in properties) {
      throw new Error(`${name} schema routing mismatch`);
    }
  }
  const memoryAction = listed.tools.find((tool) => tool.name === 'project_memory')
    ?.inputSchema?.properties?.action?.description ?? '';
  if (!memoryAction.includes('create: project_id and name required')) {
    throw new Error('project_memory action contract missing');
  }
  const memoryProperties = listed.tools.find((tool) => tool.name === 'project_memory')
    ?.inputSchema?.properties ?? {};
  if (!memoryProperties.action?.enum?.includes('search')
    || !memoryProperties.action?.enum?.includes('project_update')
    || !memoryProperties.action?.enum?.includes('query_status')
    || !memoryProperties.action?.enum?.includes('query_cancel')
    || !memoryProperties.action?.enum?.includes('export')
    || !('query' in memoryProperties) || !('limit' in memoryProperties)
    || !('export_format' in memoryProperties) || !('export_view' in memoryProperties)
    || !memoryProperties.export_format?.enum?.includes('html')
    || !memoryProperties.export_format?.enum?.includes('neo4j')
    || !('all_projects' in memoryProperties)
    || memoryProperties.detail_level?.default !== 'summary'
    || memoryProperties.body_bytes?.minimum !== 0) {
    throw new Error('project_memory visualization contract missing');
  }
  const memoryDescription = listed.tools.find((tool) => tool.name === 'project_memory')
    ?.description ?? '';
  for (const name of ['search', 'search_parallel', 'scholar_search']) {
    const layer = listed.tools.find(tool => tool.name === name)?.outputSchema?.properties
      ?.research_context?.properties?.ontology_terms?.items?.properties?.knowledge_layer;
    if (!layer?.enum?.includes('schema') || !layer.enum.includes('legacy_unclassified')) {
      throw new Error(`${name} legacy ontology output contract missing`);
    }
  }
  const brokerPhrase = 'multiple MCP sessions query the same knowledge base concurrently';
  for (const [name, title] of Object.entries({
    project_memory_search: 'Auto Ontology Local Search',
    project_memory: 'Auto Ontology Project Memory',
  })) {
    if (listed.tools.find((tool) => tool.name === name)?.title !== title) {
      throw new Error(`${name} Auto Ontology title mismatch`);
    }
  }
  for (const name of [
    'search', 'search_parallel', 'scholar_search', 'extract', 'project_memory_search', 'project_memory',
  ]) {
    const description = listed.tools.find((tool) => tool.name === name)?.description ?? '';
    if (!description.includes(brokerPhrase)) throw new Error(`${name} shared broker description missing`);
    if (!description.includes('Google Surf Auto Ontology enabled (SURF_RESEARCH=true)')) {
      throw new Error(`${name} Auto Ontology compatibility description missing`);
    }
  }
  for (const phrase of [
    'PROJECT MEMORY MANAGEMENT', 'compatibility alias', 'project_memory_search',
    'session intent', 'immutable plan revisions',
    'versioned ontology', 'bitemporal data lineage', 'entity merge or split',
    'rebuild', 'export', 'interactive HTML', 'Graphviz DOT', 'D3 JSON', 'Neo4j', 'forget',
    'search_parallel', 'scholar_search', 'extract',
  ]) {
    if (!memoryDescription.includes(phrase)) {
      throw new Error(`project_memory description missing: ${phrase}`);
    }
  }
  const searchDescription = listed.tools.find((tool) => tool.name === 'search')
    ?.description ?? '';
  for (const phrase of [
    'ALWAYS PERFORMS LIVE WEB SEARCH', 'project_memory_search', 'query_variants',
    'live web', 'exact', 'BM25', 'vector', 'code', 'graph',
    'prior searches', 'data lineage', 'versioned ontology', 'schema/entity links',
  ]) {
    if (!searchDescription.includes(phrase)) {
      throw new Error(`search research description missing: ${phrase}`);
    }
  }
  const localSearchTool = listed.tools.find((tool) => tool.name === 'project_memory_search');
  const localSearchProperties = localSearchTool?.inputSchema?.properties ?? {};
  if (!('query' in localSearchProperties) || !('limit' in localSearchProperties)
    || !('query_variants' in localSearchProperties)
    || localSearchProperties.query_variants?.maxItems !== 19
    || !('project_id' in localSearchProperties) || !('include_project_ids' in localSearchProperties)
    || !('all_projects' in localSearchProperties)
    || !('request_id' in localSearchProperties)
    || !('response_deadline_ms' in localSearchProperties)
    || localSearchTool?.annotations?.readOnlyHint !== true
    || localSearchTool?.annotations?.idempotentHint !== true
    || localSearchTool?.annotations?.openWorldHint !== false) {
    throw new Error('project_memory_search contract missing');
  }
  for (const phrase of [
    'LOCAL PROJECT KNOWLEDGE SEARCH ONLY', 'exact, BM25, vector, and graph',
    'query_variants', 'one call', 'one ranking', 'RRF', 'source_families', 'include_project_ids',
    'never opens Google', 'new external information',
  ]) {
    if (!localSearchTool?.description?.includes(phrase)) {
      throw new Error(`project_memory_search description missing: ${phrase}`);
    }
  }

  const passiveHealth = await client.callTool({ name: 'health', arguments: {} });
  if (passiveHealth.isError
    || passiveHealth.structuredContent?.research?.passive !== true
    || passiveHealth.structuredContent?.research?.database_open !== false
    || passiveHealth.structuredContent?.research?.capabilities?.passive_health_opens_database !== false) {
    throw new Error(`research passive health failed: ${JSON.stringify(passiveHealth.structuredContent?.research)}`);
  }

  const created = await client.callTool({
    name: 'project_memory',
    arguments: { action: 'create', project_id: 'smoke', name: 'Smoke project' },
  });
  if (created.isError) throw new Error('project create failed');
  for (const field of ['definition', 'review_status', 'evidence_ids']) {
    if (!(field in memoryProperties)) throw new Error(`ontology contract missing: ${field}`);
  }
  const ontology = await client.callTool({ name: 'project_memory', arguments: {
    action: 'record', record_type: 'ontology', project_id: 'smoke', ontology_kind: 'entity_type',
    name: 'Booking', aliases: ['reservation'], definition: 'A tentative reservation.', review_status: 'draft',
  } });
  if (ontology.isError || ontology.structuredContent?.record?.review_status !== 'draft') {
    throw new Error('ontology draft receipt failed');
  }
  const invalidReview = await client.callTool({ name: 'project_memory', arguments: {
    action: 'record', record_type: 'ontology', project_id: 'smoke', ontology_kind: 'entity_type',
    name: 'Booking', definition: 'Unverified review.', review_status: 'reviewed',
  } });
  if (!invalidReview.isError) throw new Error('ontology accepted review without evidence');
  const scopedSearch = await client.callTool({ name: 'search', arguments: {
    query: 'booking setup', project_id: 'smoke', limit: 2, extract_mode: 'none',
  } });
  if (scopedSearch.isError
    || scopedSearch.structuredContent?.research_context?.ontology_terms?.[0]?.definition !== 'A tentative reservation.'
    || scopedSearch.structuredContent?.meta?.evidence?.questions?.[0]?.status !== 'sources_found') {
    throw new Error(`ontology search context failed: ${JSON.stringify(scopedSearch.structuredContent)}`);
  }
  const profile = await client.callTool({
    name: 'project_memory',
    arguments: {
      action: 'project_update', project_id: 'smoke', expected_revision: 0,
      idempotency_key: 'smoke-profile-v1', purpose: 'Validate durable project context.',
    },
  });
  if (profile.isError || profile.structuredContent?.receipt?.revision !== 1) {
    throw new Error(`project profile update failed: ${JSON.stringify(profile.structuredContent)}`);
  }
  const offsetRecord = await client.callTool({
    name: 'project_memory',
    arguments: {
      action: 'record', project_id: 'smoke', asset_kind: 'document', operation: 'create',
      asset_id: 'offset-time-record', idempotency_key: 'offset-time-record-v1',
      body: 'metadata-only-body', fields: { title: 'Offset timestamp' },
      effective_at: '2026-09-10T00:00:00+00:00',
    },
  });
  if (offsetRecord.isError || offsetRecord.structuredContent?.error) {
    throw new Error(`offset timestamp rejected: ${JSON.stringify(offsetRecord.structuredContent)}`);
  }
  const metadataOnly = await client.callTool({
    name: 'project_memory',
    arguments: { action: 'get', project_id: 'smoke', record_id: 'offset-time-record', body_bytes: 0 },
  });
  if (metadataOnly.isError || metadataOnly.structuredContent?.record?.body !== undefined
    || metadataOnly.structuredContent?.record?.body_span?.total_bytes !== 18
    || !metadataOnly.structuredContent?.record?.omitted_fields?.includes('body')) {
    throw new Error(`metadata-only read failed: write=${JSON.stringify(offsetRecord.structuredContent)} read=${JSON.stringify(metadataOnly.structuredContent)}`);
  }
  const planned = await client.callTool({
    name: 'project_memory',
    arguments: {
      action: 'record',
      record_type: 'plan',
      project_id: 'smoke',
      title: 'Smoke plan',
      body: 'Validate MCP schemas.',
    },
  });
  if (planned.isError
    || JSON.stringify(planned.structuredContent).includes('Validate MCP schemas.')) {
    throw new Error('plan compact receipt failed');
  }
  const detail = await client.callTool({
    name: 'project_memory',
    arguments: { action: 'show', project_id: 'smoke' },
  });
  if (detail.isError
    || detail.structuredContent?.search_event_count !== 1
    || detail.structuredContent?.plan_count !== 1
    || detail.structuredContent?.plans !== undefined) {
    throw new Error(`project compact show failed: ${JSON.stringify({
      is_error: detail.isError ?? false,
      error: detail.structuredContent?.error,
      search_event_count: detail.structuredContent?.search_event_count,
      plan_count: detail.structuredContent?.plan_count,
      has_plans: detail.structuredContent?.plans !== undefined,
    })}`);
  }
  const indexed = await client.callTool({
    name: 'project_memory',
    arguments: {
      action: 'rebuild',
      project_id: 'smoke',
      roots: [{ label: 'repo', path: source }],
      wait_for_completion: true,
    },
  });
  if (indexed.isError || indexed.structuredContent?.index?.added_count !== 1) {
    throw new Error('project index failed');
  }
  const reused = await client.callTool({
    name: 'project_memory',
    arguments: {
      action: 'rebuild',
      project_id: 'smoke',
      roots: [{ label: 'repo', path: source }],
      wait_for_completion: true,
    },
  });
  if (reused.isError || reused.structuredContent?.index?.reused !== true) {
    throw new Error('project index reuse failed');
  }
  const localSearch = await client.callTool({
    name: 'project_memory_search',
    arguments: {
      project_id: 'smoke',
      query: 'smoke_index_token',
      query_variants: ['probe.ts', 'smoke code source'],
      limit: 5,
      request_id: 'smoke-local-query',
      response_deadline_ms: 30_000,
    },
  });
  if (localSearch.isError
    || localSearch.structuredContent?.results?.[0]?.source_family !== 'code'
    || localSearch.structuredContent?.meta?.provider !== 'local'
    || localSearch.structuredContent?.meta?.query_count !== 3
    || localSearch.structuredContent?.meta?.query_execution !== 'single_broker_request'
    || localSearch.structuredContent?.meta?.live_web_used !== false) {
    throw new Error('project local search failed');
  }
  const queryStatus = await client.callTool({
    name: 'project_memory',
    arguments: { action: 'query_status', request_id: 'smoke-local-query' },
  });
  if (queryStatus.isError || queryStatus.structuredContent?.query_status?.status !== 'completed') {
    throw new Error(`query status failed: ${JSON.stringify(queryStatus.structuredContent)}`);
  }
  const afterSearch = await client.callTool({
    name: 'project_memory',
    arguments: { action: 'show', project_id: 'smoke' },
  });
  if (afterSearch.isError || afterSearch.structuredContent?.search_event_count !== 1) {
    throw new Error('project local search mutated search history');
  }
  const visualization = await client.callTool({
    name: 'project_memory',
    arguments: {
      action: 'export',
      project_id: 'smoke',
      export_format: 'neo4j',
      export_view: 'lineage',
    },
  });
  if (visualization.isError
    || typeof visualization.structuredContent?.visualization?.path !== 'string'
    || visualization.structuredContent.visualization.node_count < 1) {
    throw new Error('project visualization export failed');
  }
  let forgotten;
  for (let attempt = 0; attempt < 5; attempt++) {
    const preview = await client.callTool({
      name: 'project_memory',
      arguments: { action: 'forget', project_id: 'smoke', forget_mode: 'preview' },
    });
    const confirmToken = preview.structuredContent?.forget?.confirm_token;
    if (preview.isError || typeof confirmToken !== 'string') {
      throw new Error('project forget preview failed');
    }
    forgotten = await client.callTool({
      name: 'project_memory',
      arguments: {
        action: 'forget',
        project_id: 'smoke',
        forget_mode: 'apply',
        confirm_token: confirmToken,
      },
    });
    if (!forgotten.isError) break;
    if (forgotten.structuredContent?.error?.message !== 'forget confirmation expired') break;
  }
  if (!forgotten || forgotten.isError) {
    throw new Error(`project forget failed: ${JSON.stringify(forgotten?.structuredContent)}`);
  }
  const restored = await client.callTool({
    name: 'project_memory',
    arguments: { action: 'forget', project_id: 'smoke', forget_mode: 'restore' },
  });
  if (restored.isError) throw new Error('project restore failed');
  console.log('MCP smoke passed');
} finally {
  let brokerPid;
  try {
    brokerPid = JSON.parse(readFileSync(join(root, 'broker', 'owner', 'owner.json'), 'utf8')).pid;
  } catch {}
  await transport.close();
  const brokerAlive = () => {
    if (!brokerPid) return false;
    try {
      process.kill(brokerPid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let attempt = 0; attempt < 200 && brokerAlive(); attempt++) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  if (brokerAlive()) throw new Error('research broker did not stop');
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  rmSync(root, { recursive: true, force: true, maxRetries: 100, retryDelay: 100 });
  rmSync(source, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
