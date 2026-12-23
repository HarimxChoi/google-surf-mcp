import { withoutLinkTargets } from '../../readingText.js';
import { createHash, randomUUID } from 'node:crypto';
import { cleanAssertionContext, renderLiteralAnswer } from '../answerEvidence.js';
import type { EvidenceReference, LiteralAnswerInput } from '../contracts.js';
import type { AssertionAggregateInput, AssertionCorrectionRecord, AssertionRecord, AssertionValue, CaptureResult, EntityAliasRecord, EntityLinkCandidate, EntityOperationRecord, EntityRecord, EvidenceRecord, OntologyTermRecord, RecordForgetPreview } from '../contracts.js';
import { aliasId, entityId, normalizeEntityName, rankEntityCandidates } from '../entities.js';
import { type KnowledgeWriteKey } from '../store.js';
import { type AssertionInput, cleanText, cleanTime, stableJson } from './common.js';
import { ServiceProjects } from './projects.js';

interface EvidenceInput {
  project_id: string;
  source_type: EvidenceRecord['source_type'];
  source_id: string;
  locator?: string;
  quote?: string;
}

interface AssertionCorrectionInput {
  project_id: string;
  target_assertion_id: string;
  replacement: AssertionValue;
  reason: string;
  evidence_ids?: string[];
  valid_from?: string;
  valid_to?: string;
}

function cleanAssertionTarget(input: { object?: string; value?: AssertionValue }): {
  object?: string;
  value?: AssertionValue;
} {
  const hasObject = input.object !== undefined;
  const hasValue = input.value !== undefined;
  if (hasObject === hasValue) throw new Error('exactly one of object or value required');
  return hasObject
    ? { object: cleanText(input.object!, 'object', 2_000) }
    : { value: input.value };
}

// Ontology terms, entities, evidence and assertions.
export abstract class ServiceKnowledge extends ServiceProjects {
  async previewForgetAssertion(
    projectIdValue: string,
    assertionId: string,
  ): Promise<RecordForgetPreview> {
    const assertion = await this.getAssertion(projectIdValue, assertionId);
    if (assertion.status !== 'suggested' && assertion.status !== 'confirmed') {
      throw new Error('assertion is not active');
    }
    const preview = {
      project_id: assertion.project_id,
      target_id: assertion.assertion_id,
      kind: 'assertion' as const,
      evidence: assertion.evidence_ids.length,
    };
    return {
      ...preview,
      confirm_token: createHash('sha256')
        .update(JSON.stringify({ ...preview, status: assertion.status, recorded_at: assertion.recorded_at }))
        .digest('hex')
        .slice(0, 16),
    };
  }

  async forgetAssertion(
    projectIdValue: string,
    assertionId: string,
    confirmToken: string,
  ): Promise<AssertionRecord> {
    const preview = await this.previewForgetAssertion(projectIdValue, assertionId);
    if (preview.confirm_token !== confirmToken) throw new Error('forget confirmation expired');
    const assertion = await this.getAssertion(preview.project_id, preview.target_id);
    return await this.store.updateAssertion({
      ...assertion,
      status: 'forgotten',
      forgotten_from_status: assertion.status as 'suggested' | 'confirmed',
      forgot_at: new Date().toISOString(),
    });
  }

  async restoreAssertion(projectIdValue: string, assertionId: string): Promise<AssertionRecord> {
    const assertion = await this.getAssertion(projectIdValue, assertionId);
    if (assertion.status !== 'forgotten' || !assertion.forgotten_from_status) {
      throw new Error('assertion is active');
    }
    const { forgot_at: _forgotAt, forgotten_from_status: status, ...restored } = assertion;
    return await this.store.updateAssertion({ ...restored, status });
  }

  async recordOntologyTerm(input: {
    idempotency_key?: string;
    review?: { actor: string; method: 'human' | 'model' | 'rule' | 'host_unspecified'; reviewed_at?: string };
    domain?: string[];
    range?: string[];
    allowed_units?: string[];
    project_id?: string;
    kind: OntologyTermRecord['kind'];
    name: string;
    aliases?: string[];
    definition?: string;
    evidence_ids?: string[];
    review_status?: 'draft' | 'reviewed';
    version?: number;
    supersedes_term_id?: string;
  }): Promise<OntologyTermRecord> {
    if (input.project_id) await this.ensureProject(input.project_id);
    const writeKey = this.knowledgeWriteKey(input);
    if (writeKey) {
      const previous = await this.store.getKnowledgeWrite(input.project_id ?? 'core', 'ontology', writeKey);
      if (previous) {
        if (input.project_id) await this.invalidateGraph(input.project_id);
        return previous as OntologyTermRecord;
      }
    }
    const name = cleanText(input.name, 'name', 200);
    let prior: OntologyTermRecord | undefined;
    if (input.supersedes_term_id) {
      prior = await this.store.getOntologyTerm(input.supersedes_term_id);
      if (!prior || prior.project_id !== input.project_id || prior.kind !== input.kind) {
        throw new Error('supersedes_term_id must match the ontology scope and kind');
      }
    }
    const version = input.version ?? (prior ? prior.version + 1 : 1);
    if (!Number.isInteger(version) || version < 1) throw new Error('version must be a positive integer');
    if (prior && version <= prior.version) throw new Error('ontology revision version must increase');
    const scope = input.project_id ?? 'core';
    const definition = input.definition === undefined ? undefined : cleanText(input.definition, 'definition', 2_000);
    const evidenceIds = [...new Set(input.evidence_ids ?? [])];
    const evidence = await Promise.all(evidenceIds.map((id) => this.store.getEvidence(id)));
    if (evidence.some((row) => !row || !input.project_id || row.project_id !== input.project_id)) {
      throw new Error('ontology evidence_ids must belong to the project');
    }
    if (input.review_status === 'reviewed' && (!definition || !evidenceIds.length)) {
      throw new Error('reviewed ontology terms require definition and project evidence_ids; use draft for unverified definitions');
    }
    const termId = createHash('sha256')
      .update(`${scope}\0${input.kind}\0${name}\0${version}`)
      .digest('hex')
      .slice(0, 24);
    const existing = await this.store.getOntologyTerm(termId);
    if (input.review && input.review_status !== 'reviewed') throw new Error('review metadata requires review_status=reviewed');
    const review = input.review_status === 'reviewed' ? {
      actor: input.review ? cleanText(input.review.actor, 'review actor', 200) : 'unspecified_host',
      method: input.review?.method ?? 'host_unspecified' as const,
      reviewed_at: cleanTime(input.review?.reviewed_at, 'reviewed_at') ?? existing?.review?.reviewed_at ?? new Date().toISOString(),
    } : undefined;
    const term: OntologyTermRecord = {
      knowledge_layer: 'schema',
      ...(review ? { review } : {}),
      ...Object.fromEntries(['domain', 'range', 'allowed_units'].filter(key => input[key as 'domain'] !== undefined)
        .map(key => [key, [...new Set(input[key as 'domain']!.map(value => cleanText(value, key, 200)))].slice(0, 20)])),
      term_id: termId,
      ...(input.project_id ? { project_id: input.project_id } : {}),
      kind: input.kind,
      name,
      aliases: [...new Set((input.aliases ?? [])
        .map((alias) => cleanText(alias, 'alias', 200)))].slice(0, 50),
      ...(definition ? { definition } : {}),
      evidence_ids: evidenceIds,
      review_status: input.review_status ?? 'draft',
      version,
      status: 'active',
      ...(input.supersedes_term_id ? { supersedes_term_id: input.supersedes_term_id } : {}),
      created_at: new Date().toISOString(),
    };
    if (existing && (existing.definition !== undefined || definition !== undefined
      || existing.evidence_ids?.length || evidenceIds.length
      || existing.review_status === 'reviewed' || input.review_status === 'reviewed')) {
      const { created_at: _oldTime, ...oldValue } = existing;
      const { created_at: _newTime, ...newValue } = term;
      if (stableJson({ evidence_ids: [], review_status: 'draft', ...oldValue }) !== stableJson(newValue)) {
        throw new Error('ontology revision already exists; use supersedes_term_id to record a new definition or review');
      }
      if (writeKey) await this.store.putOntologyRevision(undefined, existing, writeKey);
      return existing;
    }
    const stored = await this.store.putOntologyRevision(prior, term, writeKey);
    const projects = input.project_id
      ? [input.project_id]
      : (await this.store.listProjects()).map((project) => project.project_id);
    await Promise.all(projects.map(async (projectId) => await this.invalidateGraph(projectId)));
    return stored;
  }

  async getOntologyTerm(termId: string): Promise<OntologyTermRecord | undefined> {
    await this.ready();
    return await this.store.getOntologyTerm(termId);
  }

  async recordEntity(input: {
    project_id: string;
    kind: string;
    name: string;
    aliases?: string[];
    source: EntityAliasRecord['source'];
    status?: EntityRecord['status'];
  }): Promise<EntityRecord> {
    const project = await this.ensureProject(input.project_id);
    const kind = cleanText(input.kind, 'kind', 100);
    const name = cleanText(input.name, 'name', 1_000);
    const normalizedName = normalizeEntityName(name);
    if (!normalizedName) throw new Error('name has no searchable characters');
    const existingAliases = await this.store.listEntityAliases(project.project_id, normalizedName);
    for (const alias of existingAliases) {
      const existing = await this.store.getEntity(alias.entity_id);
      if (existing && existing.kind === kind && existing.status !== 'merged') return existing;
    }
    const id = entityId(project.project_id, kind, normalizedName);
    let prior = await this.store.getEntity(id);
    if (!prior) {
      const legacyName = normalizeEntityName(name.normalize('NFKC').split(/[?#]/, 1)[0]);
      if (legacyName && legacyName !== normalizedName) {
        const legacy = await this.store.getEntity(entityId(project.project_id, kind, legacyName));
        // Preserve old IDs without collapsing names that only shared a truncated prefix.
        if (legacy && normalizeEntityName(legacy.canonical_name) === normalizedName) prior = legacy;
      }
    }
    if (prior?.status === 'merged') throw new Error('entity name was merged into another entity');
    const now = new Date().toISOString();
    const entity = await this.store.putEntity(prior ?? {
      entity_id: id,
      project_id: project.project_id,
      kind,
      canonical_name: name,
      normalized_name: normalizedName,
      status: input.status ?? (input.source === 'sidecar' ? 'suggested' : 'confirmed'),
      created_at: now,
      updated_at: now,
    });
    const values = [...new Set([name, ...(input.aliases ?? [])]
      .map((alias) => cleanText(alias, 'alias', 2_000)))];
    for (const value of values) {
      const normalizedAlias = normalizeEntityName(value);
      if (!normalizedAlias) continue;
      await this.store.putEntityAlias({
        alias_id: aliasId(project.project_id, entity.entity_id, normalizedAlias),
        project_id: project.project_id,
        entity_id: entity.entity_id,
        alias: value,
        normalized_alias: normalizedAlias,
        source: input.source,
        confidence: input.source === 'sidecar' ? 0.7 : 1,
        status: 'active',
        created_at: now,
      });
    }
    await this.invalidateGraph(project.project_id);
    return entity;
  }

  async linkEntity(
    projectIdValue: string,
    nameValue: string,
    limit = 5,
  ): Promise<EntityLinkCandidate[]> {
    const project = await this.ensureProject(projectIdValue);
    const name = cleanText(nameValue, 'name', 1_000);
    const normalized = normalizeEntityName(name);
    const [entities, aliases] = await Promise.all([
      this.store.listEntities(project.project_id),
      this.store.listEntityAliases(project.project_id, normalized),
    ]);
    return rankEntityCandidates(
      name,
      entities,
      new Set(aliases.map((alias) => alias.entity_id)),
      Math.min(Math.max(limit, 1), 20),
    );
  }

  async getEntity(projectIdValue: string, entityIdValue: string): Promise<EntityRecord> {
    const project = await this.ensureProject(projectIdValue);
    const entity = await this.store.getEntity(entityIdValue);
    if (!entity || entity.project_id !== project.project_id) {
      throw new Error('entity not found in project');
    }
    return entity;
  }

  async mergeEntities(input: {
    project_id: string;
    target_entity_id: string;
    source_entity_ids: string[];
    reason: string;
  }): Promise<{ operation: EntityOperationRecord; entity: EntityRecord }> {
    const project = await this.ensureProject(input.project_id);
    const sourceIds = [...new Set(input.source_entity_ids)];
    if (!sourceIds.length || sourceIds.includes(input.target_entity_id)) {
      throw new Error('source_entity_ids must exclude the target');
    }
    const [target, ...sources] = await Promise.all([
      this.store.getEntity(input.target_entity_id),
      ...sourceIds.map((id) => this.store.getEntity(id)),
    ]);
    if (!target || target.project_id !== project.project_id || target.status === 'merged') {
      throw new Error('target entity must be active in the project');
    }
    if (sources.some((entity) => !entity || entity.project_id !== project.project_id
      || entity.status === 'merged' || entity.kind !== target.kind)) {
      throw new Error('source entities must be active and share the target kind');
    }
    const now = new Date().toISOString();
    const operationId = randomUUID();
    const activeAliases = await this.store.listEntityAliases(project.project_id);
    const targetAliases = new Map(activeAliases.filter((alias) => alias.entity_id === target.entity_id)
      .map((alias) => [alias.normalized_alias, alias]));
    const selected = activeAliases.filter((alias) => sourceIds.includes(alias.entity_id));
    const aliases: EntityAliasRecord[] = [];
    const endedAliases: EntityAliasRecord[] = [];
    for (const alias of selected) {
      let replacement = targetAliases.get(alias.normalized_alias);
      if (!replacement) {
        replacement = {
          ...alias,
          alias_id: `${aliasId(project.project_id, target.entity_id, alias.normalized_alias)}-${operationId.slice(0, 8)}`,
          entity_id: target.entity_id,
          source: 'explicit',
          confidence: 1,
          status: 'active',
          created_at: now,
          ended_at: undefined,
          moved_to_alias_id: undefined,
        };
        aliases.push(replacement);
        targetAliases.set(alias.normalized_alias, replacement);
      }
      endedAliases.push({
        ...alias,
        status: 'moved',
        moved_to_alias_id: replacement.alias_id,
        ended_at: now,
      });
    }
    const entities = [
      { ...target, status: 'confirmed' as const, updated_at: now },
      ...sources.map((entity) => ({
        ...entity!,
        status: 'merged' as const,
        merged_into_entity_id: target.entity_id,
        updated_at: now,
      })),
    ];
    const operation: EntityOperationRecord = {
      operation_id: operationId,
      project_id: project.project_id,
      kind: 'merge',
      source_entity_ids: sourceIds,
      target_entity_id: target.entity_id,
      alias_ids: selected.map((alias) => alias.alias_id),
      reason: cleanText(input.reason, 'reason', 2_000),
      created_at: now,
    };
    await this.store.putEntityOperation({ entities, endedAliases, aliases, operation });
    await this.invalidateGraph(project.project_id);
    return { operation, entity: entities[0] };
  }

  async splitEntity(input: {
    project_id: string;
    source_entity_id: string;
    target_name: string;
    aliases: string[];
    reason: string;
  }): Promise<{ operation: EntityOperationRecord; entity: EntityRecord }> {
    const project = await this.ensureProject(input.project_id);
    const source = await this.store.getEntity(input.source_entity_id);
    if (!source || source.project_id !== project.project_id || source.status === 'merged') {
      throw new Error('source entity must be active in the project');
    }
    const targetName = cleanText(input.target_name, 'target_name', 1_000);
    const requested = new Set(input.aliases.map((alias) => normalizeEntityName(
      cleanText(alias, 'alias', 2_000),
    )));
    if (!requested.size) throw new Error('aliases required');
    const activeAliases = await this.store.listEntityAliases(project.project_id);
    const selected = activeAliases.filter((alias) => alias.entity_id === source.entity_id
      && requested.has(alias.normalized_alias));
    if (selected.length !== requested.size) throw new Error('aliases must belong to the source entity');
    const normalizedName = normalizeEntityName(targetName);
    const targetId = entityId(project.project_id, source.kind, normalizedName);
    if (await this.store.getEntity(targetId)) throw new Error('split target already exists');
    const now = new Date().toISOString();
    const operationId = randomUUID();
    const entity: EntityRecord = {
      entity_id: targetId,
      project_id: project.project_id,
      kind: source.kind,
      canonical_name: targetName,
      normalized_name: normalizedName,
      status: 'confirmed',
      created_at: now,
      updated_at: now,
    };
    const values = new Map<string, string>([[normalizedName, targetName]]);
    for (const alias of selected) values.set(alias.normalized_alias, alias.alias);
    const aliases: EntityAliasRecord[] = [...values].map(([normalizedAlias, alias]) => ({
      alias_id: `${aliasId(project.project_id, targetId, normalizedAlias)}-${operationId.slice(0, 8)}`,
      project_id: project.project_id,
      entity_id: targetId,
      alias,
      normalized_alias: normalizedAlias,
      source: 'explicit',
      confidence: 1,
      status: 'active',
      created_at: now,
    }));
    const replacements = new Map(aliases.map((alias) => [alias.normalized_alias, alias.alias_id]));
    const endedAliases = selected.map((alias) => ({
      ...alias,
      status: 'moved' as const,
      moved_to_alias_id: replacements.get(alias.normalized_alias),
      ended_at: now,
    }));
    const operation: EntityOperationRecord = {
      operation_id: operationId,
      project_id: project.project_id,
      kind: 'split',
      source_entity_ids: [source.entity_id],
      target_entity_id: targetId,
      alias_ids: selected.map((alias) => alias.alias_id),
      reason: cleanText(input.reason, 'reason', 2_000),
      created_at: now,
    };
    await this.store.putEntityOperation({
      entities: [{ ...source, updated_at: now }, entity],
      endedAliases,
      aliases,
      operation,
    });
    await this.invalidateGraph(project.project_id);
    return { operation, entity };
  }

  async recordEvidence(input: EvidenceInput): Promise<EvidenceRecord> {
    const project = await this.ensureProject(input.project_id);
    const sourceId = cleanText(input.source_id, 'source_id', 2_000);
    if (!await this.store.sourceBelongsToProject(project.project_id, input.source_type, sourceId)) {
      throw new Error('evidence source must belong to the project');
    }
    return await this.store.putEvidence({
      evidence_id: randomUUID(),
      project_id: project.project_id,
      source_type: input.source_type,
      source_id: sourceId,
      ...(input.locator ? { locator: cleanText(input.locator, 'locator', 2_000) } : {}),
      ...(input.quote ? { quote: cleanText(input.quote, 'quote', 5_000) } : {}),
      created_at: new Date().toISOString(),
    });
  }

  private async resolveEvidenceReference(projectId: string, input: EvidenceReference): Promise<EvidenceRecord> {
    const recordId = cleanText(input.record_id, 'record_id', 500);
    if (typeof input.quote !== 'string' || !input.quote.trim() || input.quote.length > 5_000) {
      throw new Error('evidence_refs.quote requires an exact nonempty source quote of at most 5000 characters');
    }
    const offset = input.body_offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('evidence_refs.body_offset must be a nonnegative integer byte offset');
    const record = await this.getCatalogRecord(projectId, recordId, input.revision, offset, 64 * 1024, 0, 1);
    if (input.revision !== undefined && !('asset' in record)) {
      throw new Error('revision applies only to versioned catalog records; omit it for captured documents and local sources');
    }
    const body = record.body ?? ('record' in record && record.record ? stableJson(record.record) : '');
    let match = body.indexOf(input.quote);
    if (match < 0) {
      // Replies show a text without the addresses of its links. The stored words are what is kept as the quote.
      const reading = withoutLinkTargets(body), shown = reading.text.indexOf(input.quote);
      const span = shown < 0 ? undefined : reading.toStored({ start: shown, end: shown + input.quote.length });
      if (span && span.end - span.start <= 5_000) { match = span.start; input = { ...input, quote: body.slice(span.start, span.end) }; }
    }
    if (match < 0) throw new Error('quote not found in the stored record page; copy an exact quote and set body_offset for later pages');
    const start = (record.body_span?.start ?? offset) + Buffer.byteLength(body.slice(0, match), 'utf8');
    const sourceType = 'asset' in record ? 'catalog' : 'source' in record ? 'source'
      : 'document' in record ? 'document' : 'record_type' in record
        && (record.record_type === 'experiment' || record.record_type === 'decision') ? record.record_type : undefined;
    if (!sourceType) throw new Error('evidence_refs requires a stored document, local source, catalog body, experiment, or decision');
    return {
      evidence_id: randomUUID(), project_id: projectId, source_type: sourceType, source_id: recordId,
      locator: `bytes:${start}-${start + Buffer.byteLength(input.quote, 'utf8')}`,
      quote: input.quote, quote_hash: createHash('sha256').update(input.quote).digest('hex'),
      source_read_hash: createHash('sha256').update(body).digest('hex'),
      ...('revision' in record ? { source_revision: record.revision.revision } : {}),
      body_span: { start, end: start + Buffer.byteLength(input.quote, 'utf8') },
      created_at: new Date().toISOString(),
    };
  }

  async resolveLiteralAnswer(projectId: string, input: LiteralAnswerInput) {
    await this.ensureProject(projectId);
    const evidence = await this.resolveEvidenceReference(projectId, input);
    const selection = input.selection ?? evidence.quote!;
    if (!selection.trim() || !evidence.quote!.includes(selection)) {
      throw new Error('answer.selection must be a nonempty exact substring of the verified quote; do not include labels or paraphrase it');
    }
    const answer = renderLiteralAnswer(selection, input.transforms);
    const start = evidence.body_span!.start
      + Buffer.byteLength(evidence.quote!.slice(0, evidence.quote!.indexOf(selection)), 'utf8');
    return { answer, source: { record_id: evidence.source_id, revision: evidence.source_revision,
      body_span: { start, end: start + Buffer.byteLength(selection, 'utf8') }, quote_hash: evidence.quote_hash,
      selection_hash: createHash('sha256').update(selection).digest('hex') }, transforms: input.transforms ?? [],
      verification: { status: 'exact_source_quote' as const, factual_correctness: 'not_checked' as const } };
  }

  private knowledgeWriteKey(input: { idempotency_key?: string }): KnowledgeWriteKey | undefined {
    if (input.idempotency_key === undefined) return undefined;
    const { idempotency_key, ...content } = input;
    return { key: cleanText(idempotency_key, 'idempotency_key', 500),
      request_hash: createHash('sha256').update(stableJson(JSON.parse(JSON.stringify(content)))).digest('hex') };
  }

  async recordAssertion(input: AssertionInput): Promise<AssertionRecord> {
    const project = await this.ensureProject(input.project_id);
    const writeKey = this.knowledgeWriteKey(input);
    if (writeKey) {
      const previous = await this.store.getKnowledgeWrite(project.project_id, 'assertion', writeKey);
      if (previous) {
        await this.invalidateGraph(project.project_id);
        return previous as AssertionRecord;
      }
    }
    const target = cleanAssertionTarget(input);
    const status = input.status ?? 'suggested';
    if (input.source === 'sidecar' && status !== 'suggested') {
      throw new Error('sidecar assertions must start as suggested');
    }
    if (input.confidence !== undefined
      && (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1)) {
      throw new Error('confidence must be between 0 and 1');
    }
    const evidenceIds = [...new Set(input.evidence_ids ?? [])];
    const evidence = await Promise.all(evidenceIds.map((id) => this.store.getEvidence(id)));
    if (evidence.some((row) => !row || row.project_id !== project.project_id)) {
      throw new Error('evidence_ids must belong to the project and identify EvidenceRecord.evidence_id values, not document_id or record_id. Use existing evidence IDs; do not substitute or invent them.');
    }
    const validFrom = cleanTime(input.valid_from, 'valid_from');
    const validTo = cleanTime(input.valid_to, 'valid_to');
    if (validFrom && validTo && validFrom > validTo) throw new Error('valid_from must precede valid_to');
    const context = cleanAssertionContext(input.context);
    if ((input.evidence_refs?.length ?? 0) > 20) throw new Error('evidence_refs accepts at most 20 source quotes');
    const resolved: EvidenceRecord[] = [];
    const seenRefs = new Set<string>();
    for (const ref of input.evidence_refs ?? []) {
      const key = stableJson(ref);
      if (seenRefs.has(key)) continue;
      seenRefs.add(key);
      resolved.push(await this.resolveEvidenceReference(project.project_id, ref));
    }
    const stored = await this.store.putAssertion({
      assertion_id: randomUUID(),
      project_id: project.project_id,
      subject: cleanText(input.subject, 'subject', 2_000),
      predicate: cleanText(input.predicate, 'predicate', 200),
      ...(input.unit ? { unit: cleanText(input.unit, 'unit', 80) } : {}),
      ...(context ? { context } : {}),
      ...target,
      status,
      source: input.source,
      ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
      evidence_ids: [...evidenceIds, ...resolved.map(row => row.evidence_id)],
      ontology_version: input.ontology_version ?? 1,
      ...(validFrom ? { valid_from: validFrom } : {}),
      ...(validTo ? { valid_to: validTo } : {}),
      recorded_at: new Date().toISOString(),
    }, resolved, writeKey);
    await this.invalidateGraph(project.project_id);
    return stored;
  }

  async aggregateAssertions(projectIds: string[], input: AssertionAggregateInput) {
    if (!projectIds.length) throw new Error('at least one project is required');
    for (const id of projectIds) await this.ensureProject(id);
    if (!['count', 'min', 'max', 'sum', 'mean'].includes(input.operation)) throw new Error('unsupported aggregate operation');
    if (input.subjects && (input.subject || !input.subjects.length || input.subjects.length > 500)) {
      throw new Error('subjects needs 1-500 members and cannot be combined with subject');
    }
    const normalized = { ...input, ...(input.predicate ? { predicate: cleanText(input.predicate, 'predicate', 200) } : {}),
      ...(input.subject ? { subject: cleanText(input.subject, 'subject', 2000) } : {}),
      ...(input.subjects ? { subjects: [...new Set(input.subjects.map(subject => cleanText(subject, 'subject', 2000)))].sort() } : {}),
      context: cleanAssertionContext(input.context),
      ...(input.unit ? { unit: cleanText(input.unit, 'unit', 80) } : {}),
      valid_at: cleanTime(input.valid_at, 'valid_at'), recorded_as_of: cleanTime(input.recorded_as_of, 'recorded_as_of') };
    return await this.store.aggregateAssertions([...new Set(projectIds)].sort(), normalized);
  }

  async correctAssertion(input: AssertionCorrectionInput): Promise<{
    correction: AssertionCorrectionRecord;
    assertion: AssertionRecord;
  }> {
    const project = await this.ensureProject(input.project_id);
    const target = await this.store.getAssertion(input.target_assertion_id);
    if (!target || target.project_id !== project.project_id) {
      throw new Error('target_assertion_id must belong to the project');
    }
    if (target.status !== 'suggested' && target.status !== 'confirmed') {
      throw new Error('target assertion is not active');
    }
    let replacementTarget: { object?: string; value?: AssertionValue };
    if (target.object !== undefined) {
      if (typeof input.replacement !== 'string') {
        throw new Error('entity assertion replacement must be a string');
      }
      replacementTarget = { object: cleanText(input.replacement, 'replacement', 2_000) };
    } else {
      replacementTarget = { value: input.replacement };
    }
    if (target.object === replacementTarget.object && target.value === replacementTarget.value) {
      throw new Error('correction must change the assertion');
    }
    const evidenceIds = [...new Set([...(target.evidence_ids ?? []), ...(input.evidence_ids ?? [])])];
    const evidence = await Promise.all(evidenceIds.map((id) => this.store.getEvidence(id)));
    if (evidence.some((row) => !row || row.project_id !== project.project_id)) {
      throw new Error('evidence_ids must belong to the project');
    }
    const validFrom = cleanTime(input.valid_from, 'valid_from') ?? target.valid_from;
    const validTo = cleanTime(input.valid_to, 'valid_to') ?? target.valid_to;
    if (validFrom && validTo && validFrom > validTo) throw new Error('valid_from must precede valid_to');
    const now = new Date().toISOString();
    const replacement: AssertionRecord = {
      ...(target.unit ? { unit: target.unit } : {}),
      ...(target.context ? { context: target.context } : {}),
      assertion_id: randomUUID(),
      project_id: project.project_id,
      subject: target.subject,
      predicate: target.predicate,
      ...replacementTarget,
      status: 'confirmed',
      source: 'explicit',
      evidence_ids: evidenceIds,
      ontology_version: target.ontology_version,
      ...(validFrom ? { valid_from: validFrom } : {}),
      ...(validTo ? { valid_to: validTo } : {}),
      recorded_at: now,
      supersedes_assertion_id: target.assertion_id,
    };
    const correction: AssertionCorrectionRecord = {
      correction_id: randomUUID(),
      project_id: project.project_id,
      target_assertion_id: target.assertion_id,
      replacement_assertion_id: replacement.assertion_id,
      reason: cleanText(input.reason, 'reason', 2_000),
      created_at: now,
    };
    await this.store.putAssertionCorrection({
      ...target,
      status: 'superseded',
      superseded_from_status: target.status,
      recorded_until: now,
    }, replacement, correction);
    await this.invalidateGraph(project.project_id);
    return { correction, assertion: replacement };
  }

  async getAssertion(projectIdValue: string, assertionId: string): Promise<AssertionRecord> {
    const project = await this.ensureProject(projectIdValue);
    const assertion = await this.store.getAssertion(assertionId);
    if (!assertion || assertion.project_id !== project.project_id) {
      throw new Error('assertion not found in project');
    }
    return assertion;
  }

  protected async recordMetadataAssertions(
    projectId: string,
    documentIdValue: string,
    entity: EntityRecord,
    row: CaptureResult,
  ): Promise<void> {
    const facts: Array<{ predicate: string; value: AssertionValue }> = [
      ...(row.authors ? [{ predicate: 'authors', value: row.authors }] : []),
      ...(row.publication ? [{ predicate: 'published_in', value: row.publication }] : []),
      ...(row.year !== undefined ? [{ predicate: 'publication_year', value: row.year }] : []),
      ...(row.published_at ? [{ predicate: 'publication_date', value: row.published_at }] : []),
      ...(row.doi ? [{ predicate: 'doi', value: row.doi }] : []),
      ...(row.subject ? [{ predicate: 'subject', value: row.subject }] : []),
      ...(row.keywords?.length ? [{ predicate: 'keywords', value: row.keywords.join(', ') }] : []),
      ...(row.page_count !== undefined ? [{ predicate: 'page_count', value: row.page_count }] : []),
    ];
    let evidence: EvidenceRecord | undefined;
    for (const fact of facts) {
      const existing = await this.store.findAssertion({
        projectId,
        subject: entity.entity_id,
        predicate: fact.predicate,
        value: fact.value,
      });
      if (existing) continue;
      evidence ??= await this.recordEvidence({
        project_id: projectId,
        source_type: 'document',
        source_id: documentIdValue,
        locator: 'document_metadata',
      });
      await this.recordAssertion({
        project_id: projectId,
        subject: entity.entity_id,
        predicate: fact.predicate,
        value: fact.value,
        source: 'sidecar',
        confidence: 0.8,
        evidence_ids: [evidence.evidence_id],
      });
    }
  }
}
