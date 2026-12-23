import { isGoogleLink } from '../../googleLinks.js';
import { createHash, randomUUID } from 'node:crypto';
import type { KnowledgeBundle } from '../contracts.js';
import { usableEvidence } from '../../extractionQuality.js';
import { readExtractionProvenance } from '../../extractionProvenance.js';
import { readDocumentSourceMap, remapDocumentSourceMap, sliceDocumentSourceMaps, type DocumentSourceMap } from '../../documentSourceMap.js';
import { MAX_RESEARCH_CAPTURE_CHARS } from '../../searchLimits.js';
import type { CaptureResult, ResearchReceipt, ResearchSearchContext, SearchEventRecord } from '../contracts.js';
import { documentChunks } from '../documentChunks.js';
import { normalizeEntityName } from '../entities.js';
import { type RepositoryDecision } from '../github.js';
import { RETRIEVAL_ALGORITHM_VERSION, cleanText } from './common.js';
import { ServiceSearch } from './search.js';

interface CaptureInput {
  tool: 'search' | 'search_parallel' | 'scholar_search' | 'extract';
  project_id?: string;
  memory_handle?: string;
  session_id?: string;
  session_intent?: string;
  query?: string;
  queries?: string[];
  payload: Record<string, unknown>;
}

export interface StoredPage { url: string; title: string; content: string; captured_at: string; source_map?: DocumentSourceMap }

function canonicalUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|gclid$|fbclid$)/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.toString();
  } catch {
    return undefined;
  }
}

function documentId(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 32);
}

function classify(result: CaptureResult, tool: CaptureInput['tool']): 'paper' | 'repo' | 'web' {
  const url = result.url.toLowerCase();
  if (/github\.com|gitlab\.com|codeberg\.org/.test(url)) return 'repo';
  if (
    tool === 'scholar_search'
    || result.is_pdf
    || /arxiv\.org|biorxiv\.org|openreview\.net|doi\.org|pubmed|acm\.org|ieee\.org/.test(url)
  ) return 'paper';
  return 'web';
}

function shortLabel(title: string): string {
  return title.trim().split(/\s+/).slice(0, 2).join(' ').slice(0, 40);
}

function queryTerms(value: string): Set<string> {
  return new Set(value.toLocaleLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? []);
}

function querySimilarity(left: string, right: string): number {
  const a = normalizeEntityName(left);
  const b = normalizeEntityName(right);
  if (a === b) return 1;
  const leftTerms = queryTerms(a);
  const rightTerms = queryTerms(b);
  if (!leftTerms.size || !rightTerms.size) return 0;
  let overlap = 0;
  for (const term of leftTerms) if (rightTerms.has(term)) overlap++;
  return overlap / Math.max(leftTerms.size, rightTerms.size);
}

function eventQueries(event: SearchEventRecord): string[] {
  return [...new Set([event.query, ...(event.queries ?? [])]
    .filter((query): query is string => !!query?.trim()))];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function captureRows(input: CaptureInput): CaptureResult[] {
  if (input.tool === 'extract') {
    const row = input.payload;
    if (typeof row.url !== 'string') return [];
    return [{
      title: typeof row.title === 'string' ? row.title : row.url,
      url: row.url,
      content: typeof row.content === 'string' ? row.content : undefined,
      description: typeof row.description === 'string'
        ? row.description
        : typeof row.excerpt === 'string' ? row.excerpt : undefined,
      is_pdf: row.is_pdf === true,
      page_count: typeof row.page_count === 'number' ? row.page_count : undefined,
      extraction_provenance: readExtractionProvenance(row.extraction_provenance),
      source_map: readDocumentSourceMap(row.source_map),
      extraction_quality: typeof row.extraction_quality === 'string'
        ? row.extraction_quality
        : undefined,
      authors: typeof row.authors === 'string' ? row.authors : undefined,
      publication: typeof row.publication === 'string' ? row.publication : undefined,
      published_at: typeof row.published_at === 'string' ? row.published_at : undefined,
      year: typeof row.year === 'number' ? row.year : undefined,
      doi: typeof row.doi === 'string' ? row.doi : undefined,
      keywords: Array.isArray(row.keywords)
        ? row.keywords.filter((value): value is string => typeof value === 'string')
        : undefined,
      canonical_url: typeof row.canonical_url === 'string' ? row.canonical_url : undefined,
      language: typeof row.language === 'string' ? row.language : undefined,
      subject: typeof row.subject === 'string' ? row.subject : undefined,
      creator: typeof row.creator === 'string' ? row.creator : undefined,
      producer: typeof row.producer === 'string' ? row.producer : undefined,
      created_at: typeof row.created_at === 'string' ? row.created_at : undefined,
      modified_at: typeof row.modified_at === 'string' ? row.modified_at : undefined,
      cited_by_count: typeof row.cited_by_count === 'number' ? row.cited_by_count : undefined,
      scholar_id: typeof row.scholar_id === 'string' ? row.scholar_id : undefined,
    }];
  }

  const rows: Record<string, unknown>[] = [];
  const results = Array.isArray(input.payload.results) ? input.payload.results : [];
  if (input.tool === 'search_parallel') {
    for (const group of results) {
      const record = asRecord(group);
      if (!record || !Array.isArray(record.results)) continue;
      for (const row of record.results) {
        const item = asRecord(row);
        if (item) rows.push(item);
      }
    }
  } else {
    for (const row of results) {
      const item = asRecord(row);
      if (item) rows.push(item);
    }
  }

  return rows.flatMap((row) => {
    const scholarFallback = typeof row.scholar_id === 'string'
      ? `https://scholar.google.com/scholar?cluster=${encodeURIComponent(row.scholar_id)}`
      : undefined;
    const url = typeof row.url === 'string'
      ? row.url
      : typeof row.full_text_url === 'string' ? row.full_text_url : scholarFallback;
    // Google's redirect links expire and say nothing about the page, so they are no identity for a stored source.
    if (typeof row.title !== 'string' || !url || isGoogleLink(url)) return [];
    return [{
      title: row.title,
      url,
      description: typeof row.description === 'string' ? row.description : undefined,
      snippet: typeof row.snippet === 'string' ? row.snippet : undefined,
      content: typeof row.content === 'string' ? row.content : undefined,
      is_pdf: row.is_pdf === true,
      page_count: typeof row.page_count === 'number' ? row.page_count : undefined,
      extraction_provenance: readExtractionProvenance(row.extraction_provenance),
      source_map: readDocumentSourceMap(row.source_map),
      extraction_quality: typeof row.extraction_quality === 'string'
        ? row.extraction_quality
        : undefined,
      authors: typeof row.authors === 'string' ? row.authors : undefined,
      publication: typeof row.publication === 'string' ? row.publication : undefined,
      published_at: typeof row.published_at === 'string' ? row.published_at : undefined,
      year: typeof row.year === 'number' ? row.year : undefined,
      doi: typeof row.doi === 'string' ? row.doi : undefined,
      keywords: Array.isArray(row.keywords)
        ? row.keywords.filter((value): value is string => typeof value === 'string')
        : undefined,
      canonical_url: typeof row.canonical_url === 'string' ? row.canonical_url : undefined,
      language: typeof row.language === 'string' ? row.language : undefined,
      subject: typeof row.subject === 'string' ? row.subject : undefined,
      creator: typeof row.creator === 'string' ? row.creator : undefined,
      producer: typeof row.producer === 'string' ? row.producer : undefined,
      created_at: typeof row.created_at === 'string' ? row.created_at : undefined,
      modified_at: typeof row.modified_at === 'string' ? row.modified_at : undefined,
      cited_by_count: typeof row.cited_by_count === 'number' ? row.cited_by_count : undefined,
      scholar_id: typeof row.scholar_id === 'string' ? row.scholar_id : undefined,
    }];
  });
}

function repositoryDecisions(payload: Record<string, unknown>): RepositoryDecision[] {
  const meta = asRecord(payload.meta);
  if (!Array.isArray(meta?.repository_ingest)) return [];
  return meta.repository_ingest.flatMap((value) => {
    const row = asRecord(value);
    if (!row || typeof row.repository !== 'string' || typeof row.action !== 'string'
      || typeof row.reason !== 'string') return [];
    if (!['readme', 'queued', 'web_only'].includes(row.action)) return [];
    return [{
      repository: row.repository,
      action: row.action as RepositoryDecision['action'],
      reason: row.reason,
      ...(typeof row.stars === 'number' ? { stars: row.stars } : {}),
      ...(typeof row.source_bytes === 'number' ? { source_bytes: row.source_bytes } : {}),
      ...(typeof row.source_files === 'number' ? { source_files: row.source_files } : {}),
    }];
  });
}

// Keeps web results and knowledge that a caller hands over, and gives web searches their project context.
export abstract class ServiceCapture extends ServiceSearch {
  async recordKnowledge(input: { project_id: string; idempotency_key: string; knowledge: KnowledgeBundle;
    query: string; limit?: number; request_id?: string; response_deadline_ms?: number }) {
    const project = await this.ensureProject(input.project_id);
    const batchKey = cleanText(input.idempotency_key, 'idempotency_key', 500);
    const query = cleanText(input.query, 'query', 400);
    const terms = input.knowledge.ontology_terms ?? [];
    const facts = input.knowledge.assertions;
    if (terms.length > 20 || !facts.length || facts.length > 20) {
      throw new Error('knowledge accepts at most 20 ontology_terms and 1-20 assertions per call');
    }
    for (const entries of [terms, facts]) {
      const keys = entries.map(entry => cleanText(entry.key, 'knowledge entry key', 100));
      if (new Set(keys).size !== keys.length) throw new Error('knowledge entry keys must be unique within each record kind');
    }
    const records: Array<{ key: string; record_type: 'ontology' | 'assertion'; record_id: string; evidence_ids?: string[] }> = [];
    const errors: Array<{ key: string; record_type: 'ontology' | 'assertion'; message: string }> = [];
    const key = (kind: string, entry: string) => createHash('sha256').update(`${batchKey}\0${kind}\0${entry}`).digest('hex');
    for (const term of terms) {
      try {
        const stored = await this.recordOntologyTerm({ project_id: project.project_id, kind: term.kind,
          name: term.name, definition: term.definition, idempotency_key: key('ontology', term.key) });
        records.push({ key: term.key, record_type: 'ontology', record_id: stored.term_id });
      } catch (error) {
        errors.push({ key: term.key, record_type: 'ontology', message: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
      }
    }
    for (const fact of facts) {
      try {
        if (!fact.evidence_refs?.length) throw new Error('each knowledge assertion requires at least one exact source evidence_ref');
        const { key: entryKey, ...content } = fact;
        const stored = await this.recordAssertion({ ...content, project_id: project.project_id, source: 'explicit',
          idempotency_key: key('assertion', entryKey) });
        records.push({ key: fact.key, record_type: 'assertion', record_id: stored.assertion_id, evidence_ids: stored.evidence_ids });
      } catch (error) {
        errors.push({ key: fact.key, record_type: 'assertion', message: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
      }
    }
    const subjects = [...new Set(facts.map(fact => fact.subject.trim().slice(0, 400)))]
      .filter(subject => subject && subject !== query).slice(0, 19);
    const search = await this.searchBatch(project.project_id, query, subjects, input.limit ?? 10, [], undefined,
      { retrieval_lanes: ['graph'], kinds: ['assertion'] }, true, false, input.request_id, input.response_deadline_ms);
    const storedIds = new Set(records.filter(record => record.record_type === 'assertion').map(record => record.record_id));
    return { status: errors.length ? records.length ? 'partial' : 'failed' : 'ready', records, errors,
      idempotency_scope: 'per_record', retrieved_assertion_ids: search.results.filter(hit => storedIds.has(hit.document_id)).map(hit => hit.document_id), search };
  }

  async researchSearchContext(
    projectIdValue: string,
    queries: string[],
    limit = 3,
  ): Promise<ResearchSearchContext | undefined> {
    const project = await this.ensureProject(projectIdValue);
    const current = queries.map((query) => cleanText(query, 'query', 400));
    const labels = new Set<string>();
    for (const query of current) {
      const words = query.toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
      for (let start = 0; start < words.length; start++) {
        for (let size = 1; size <= 5 && start + size <= words.length; size++) {
          labels.add(words.slice(start, start + size).join(' '));
        }
      }
    }
    const ontology_terms = (await this.store.findOntologyTerms(project.project_id, [...labels]))
      .slice(0, 6).map((term) => ({
        term_id: term.term_id, name: term.name, kind: term.kind, version: term.version,
        ...(term.project_id ? { project_id: term.project_id } : {}),
        ...(term.definition ? { definition: term.definition.slice(0, 400) } : {}),
        ...(term.definition && term.definition.length > 400 ? { definition_truncated: true } : {}),
        aliases: term.aliases.slice(0, 5),
        evidence_ids: (term.evidence_ids ?? []).slice(0, 5),
        review_status: term.review_status ?? 'draft' as const,
        knowledge_layer: term.knowledge_layer ?? 'legacy_unclassified' as const,
        ...(term.review ? { review: term.review } : {}),
      }));
    const assertions = (await this.store.findContextAssertions(project.project_id, [...labels])).map(row => ({
      assertion_id: row.assertion_id, project_id: row.project_id, subject: row.subject, predicate: row.predicate,
      ...(row.object !== undefined ? { object: row.object } : {}),
      ...(row.value !== undefined ? { value: typeof row.value === 'string' ? row.value.slice(0, 400) : row.value } : {}),
      ...(row.unit ? { unit: row.unit } : {}), evidence_ids: row.evidence_ids.slice(0,5), status: row.status,
      recorded_at: row.recorded_at, knowledge_layer: 'instance' as const,
    }));
    const events = await this.store.listRecentSearchEvents(project.project_id, 50);
    const candidates = events.flatMap((event, eventIndex) => eventQueries(event).map((query) => {
      const similarity = Math.max(...current.map((value) => querySimilarity(value, query)));
      const relation = similarity === 1 ? 'same' as const
        : similarity >= 0.25 ? 'related' as const
          : 'recent' as const;
      const observation = event.observations?.find((item) => item.summary || item.title);
      const surface = observation
        ? `${observation.title ? `${observation.title}: ` : ''}${observation.summary}`.trim().slice(0, 180)
        : undefined;
      return {
        query: query.slice(0, 120),
        relation,
        similarity,
        eventIndex,
        searched_at: event.observed_at.slice(0, 10),
        results: event.document_ids?.length ?? 0,
        ...(surface ? { surface } : {}),
      };
    }));
    const seen = new Set<string>();
    const prior_searches = candidates
      .sort((a, b) => b.similarity - a.similarity || a.eventIndex - b.eventIndex)
      .filter((entry) => {
        const key = normalizeEntityName(entry.query);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, Math.min(Math.max(limit, 1), 3))
      .map(({ similarity: _similarity, eventIndex: _eventIndex, ...entry }) => entry);
    return prior_searches.length || ontology_terms.length || assertions.length
      ? { prior_searches, ...(ontology_terms.length ? { ontology_terms } : {}), ...(assertions.length ? { assertions } : {}) } : undefined;
  }

  // The text of a page that this project already read, so that a second look needs no download.
  async storedPage(projectIdValue: string | undefined, address: string, maxAgeMs: number): Promise<StoredPage | undefined> {
    const url = canonicalUrl(address);
    if (!this.options.enabled || !url) return undefined;
    const project = await this.ensureProject(projectIdValue), id = documentId(url);
    const page = await this.store.getProjectEvidenceSource(project.project_id, id);
    if (page?.source_kind !== 'document' || !page.text) return undefined;
    const captured_at = await this.store.documentTextTime(id, page.chunk_set_id);
    if (!captured_at || Date.now() - Date.parse(captured_at) > maxAgeMs) return undefined;
    // The title was put in front of the text for searching.
    const content = page.text.startsWith(`${page.title}\n`) ? page.text.slice(page.title.length + 1) : page.text;
    return { url, title: page.title, content, captured_at, source_map: remapDocumentSourceMap(page.source_map, page.text, content, page.text.length - content.length, 0) };
  }

  async capture(input: CaptureInput): Promise<ResearchReceipt> {
    if (!this.options.enabled) {
      return { project_id: 'off', stored: 0, rag_active: 0, rag_inactive: 0, excluded: 0, summary: 'Memory: disabled' };
    }
    try {
      const project = await this.ensureProject(input.project_id);
      const rows = captureRows(input);
      const unique = new Map<string, CaptureResult>();
      let excluded = 0;
      for (const row of rows) {
        const url = canonicalUrl(row.url);
        if (!url) {
          excluded++;
          continue;
        }
        if (unique.has(url)) {
          excluded++;
          continue;
        }
        unique.set(url, { ...row, url });
      }

      const provisionalIntent = input.query
        ?? input.queries?.slice(0, 3).join('; ')
        ?? [...unique.values()][0]?.title;
      const memory = input.project_id || input.memory_handle || input.session_id
        ? await this.ensureMemorySession(
          project.project_id,
          input.memory_handle,
          provisionalIntent,
          input.session_id,
          input.session_intent,
        )
        : undefined;

      const now = new Date().toISOString();
      const repoDecisions = repositoryDecisions(input.payload);
      const kinds = { paper: [] as string[], repo: [] as string[], web: [] as string[] };
      let ragActive = 0;
      const documentIds: string[] = [];
      const observations: Array<{ document_id: string; title: string; summary: string }> = [];
      for (const row of unique.values()) {
        const id = documentId(row.url);
        const kind = classify(row, input.tool);
        const content = row.content?.trim();
        const active = !!content && usableEvidence(row.extraction_quality);
        const text = active
          ? `${row.title}\n${content}`.slice(0, MAX_RESEARCH_CAPTURE_CHARS)
          : undefined;
        const chunks = text ? documentChunks(text) : [];
        const contentHash = text ? createHash('sha256').update(text).digest('hex') : undefined;
        const sourceMap = text && row.content && content
          ? remapDocumentSourceMap(row.source_map, row.content, text, row.content.indexOf(content), row.title.length + 1)
          : undefined;
        const sourceMapId = sourceMap ? await this.store.putDocumentSourceMap(sourceMap) : undefined;
        const chunkSetId = contentHash && sourceMapId
          ? createHash('sha256').update(`${contentHash}\0${sourceMapId}`).digest('hex') : contentHash;
        kinds[kind].push(shortLabel(row.title));
        documentIds.push(id);
        observations.push({
          document_id: id,
          title: row.title.slice(0, 200),
          summary: (row.description ?? row.snippet ?? '').slice(0, 4_000),
        });
        if (active) ragActive++;
        await this.store.upsertDocument({
          document_id: id,
          canonical_url: row.url,
          title: row.title.slice(0, 1_000),
          kind,
          ...(row.authors ? { authors: row.authors.slice(0, 2_000) } : {}),
          ...(row.publication ? { publication: row.publication.slice(0, 1_000) } : {}),
          ...(row.published_at ? { published_at: row.published_at.slice(0, 100) } : {}),
          ...(row.year !== undefined ? { year: row.year } : {}),
          ...(row.doi ? { doi: row.doi.slice(0, 500) } : {}),
          ...(row.description ? { description: row.description.slice(0, 4_000) } : {}),
          ...(row.keywords?.length ? { keywords: row.keywords.slice(0, 100) } : {}),
          ...(row.canonical_url ? { canonical_url: row.canonical_url.slice(0, 2_000) } : {}),
          ...(row.language ? { language: row.language.slice(0, 100) } : {}),
          ...(row.subject ? { subject: row.subject.slice(0, 2_000) } : {}),
          ...(row.creator ? { creator: row.creator.slice(0, 1_000) } : {}),
          ...(row.producer ? { producer: row.producer.slice(0, 1_000) } : {}),
          ...(row.created_at ? { created_at: row.created_at.slice(0, 100) } : {}),
          ...(row.modified_at ? { modified_at: row.modified_at.slice(0, 100) } : {}),
          ...(row.page_count !== undefined ? { page_count: row.page_count } : {}),
          ...(row.scholar_id ? { scholar_id: row.scholar_id } : {}),
          ...(contentHash ? { content_hash: contentHash } : {}),
          updated_at: now,
        });
        await this.store.upsertMembership({
          project_id: project.project_id,
          document_id: id,
          state: active ? 'lexical_active' : 'metadata_archive',
          added_at: now,
          updated_at: now,
        });
        const entity = await this.recordEntity({
          project_id: project.project_id,
          kind,
          name: row.title,
          aliases: [row.url, ...(row.scholar_id ? [row.scholar_id] : [])],
          source: 'deterministic',
          status: 'confirmed',
        });
        await this.recordMetadataAssertions(project.project_id, id, entity, row);
        if (active && chunkSetId) {
          const chunkMaps = text && sourceMap ? sliceDocumentSourceMaps(sourceMap, text, chunks.map(chunk => ({
            start: chunk.start,
            end: chunk.start + chunk.text.length,
          }))) : [];
          const stagedChunks = chunks.map((chunk) => ({
            chunk_id: `${id}_${chunkSetId.slice(0, 16)}_${chunk.chunk_index}`,
            document_id: id,
            chunk_set_id: chunkSetId,
            chunk_index: chunk.chunk_index,
            title: row.title.slice(0, 1_000),
            url: row.url,
            text: chunk.text,
            content_hash: chunk.content_hash,
            ...(chunkMaps[chunk.chunk_index] ? { source_map: chunkMaps[chunk.chunk_index] } : {}),
            updated_at: now,
          }));
          await this.store.stageDocumentChunks(stagedChunks);
          await this.store.publishDocumentChunkSet({
            document_id: id,
            canonical_url: row.url,
            title: row.title.slice(0, 1_000),
            content_hash: contentHash,
            extraction_provenance: row.extraction_provenance ?? null,
            source_map_id: sourceMapId ?? null,
            updated_at: now,
          }, {
            project_id: project.project_id,
            document_id: id,
            state: 'lexical_active',
            added_at: now,
            updated_at: now,
          }, chunkSetId);
        }
        if (row.cited_by_count !== undefined) {
          await this.store.createMetadataObservation({
            metadata_observation_id: randomUUID(),
            project_id: project.project_id,
            document_id: id,
            kind: 'citation_count',
            value: row.cited_by_count,
            source: 'google_scholar',
            observed_at: now,
          });
        }
      }

      const searchEventId = randomUUID();
      await this.store.createSearchEvent({
        search_event_id: searchEventId,
        project_id: project.project_id,
        plan_revision_id: project.active_plan_revision_id,
        tool: input.tool,
        query: input.query,
        queries: input.queries,
        memory_handle: memory?.session.memory_handle,
        document_ids: documentIds,
        observations,
        repository_ingest: repoDecisions,
        observed_at: now,
      });
      await this.invalidateGraph(project.project_id);
      if (ragActive) {
        const job = await this.queueKnowledgeJob({
          project_id: project.project_id,
          kind: 'retrieval_index',
          source_hash: createHash('sha256').update(searchEventId).digest('hex'),
          schema_version: 'capture-index-v1',
          algorithm_version: RETRIEVAL_ALGORITHM_VERSION,
          affected_source_ids: documentIds,
        });
        this.scheduleCaptureIndex(job);
      }

      const stored = unique.size;
      const ragInactive = stored - ragActive;
      const labels = { paper: 'paper', repo: 'repo', web: 'search summary' } as const;
      const addedParts = (['paper', 'repo', 'web'] as const).flatMap((kind) => {
        if (!kinds[kind].length) return [];
        const examples = [...new Set(kinds[kind])].slice(0, 2).join(', ');
        return [`${labels[kind]} ${kinds[kind].length}${examples ? ` (${examples})` : ''}`];
      });
      const intentLabel = memory?.intent?.intent.slice(0, 40) || 'unspecified';
      const repoParts = repoDecisions.slice(0, 2).map((decision) => (
        decision.action === 'queued'
          ? `${decision.repository} code indexing queued`
          : decision.action === 'readme'
            ? `${decision.repository} README only`
            : `${decision.repository} web result only (${decision.reason})`
      ));
      const summary = `Project: ${project.name} | Session: ${intentLabel} | Stored: ${addedParts.join(', ') || 'none'}${repoParts.length ? ` | Repos: ${repoParts.join(', ')}` : ''} | Status: ready`;
      return {
        project_id: project.project_id,
        ...(memory ? { memory_handle: memory.session.memory_handle } : {}),
        ...(memory?.intent ? { session_intent: memory.intent.intent } : {}),
        stored,
        rag_active: ragActive,
        rag_inactive: ragInactive,
        excluded,
        summary,
      };
    } catch {
      this.state = 'unavailable';
      return {
        project_id: input.project_id ?? 'inbox',
        stored: 0,
        rag_active: 0,
        rag_inactive: 0,
        excluded: 0,
        summary: 'Memory: needs attention',
      };
    }
  }
}
