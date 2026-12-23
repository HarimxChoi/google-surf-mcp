import { createHash, randomUUID } from 'node:crypto';
import { legacyCatalogFields } from '../catalogFields.js';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { documentSourceRefs, readDocumentSourceMap, remapDocumentSourceMap } from '../../documentSourceMap.js';
import { cleanCapturedSpan } from '../../evidence.js';
import { selectDocumentEvidence } from '../../documentEvidence.js';
import { RANKED_SUMMARY_MAX_CHARS } from '../../responseLimits.js';
import { MAX_RESEARCH_CAPTURE_CHARS } from '../../searchLimits.js';
import type { CatalogAssetKind, CatalogRecordReadback, CatalogTimelineEvent, DurableWriteReceipt, LegacyRecordReadback, DocumentRecordReadback, FocusedRecordReadback, ProjectRecord, SourceRecordReadback } from '../contracts.js';
import { type CatalogWriteInput } from './types.js';
import { cleanText, cleanTime, stableJson, mapConcurrent } from './common.js';
import { ServiceIndexJobs } from './indexJobs.js';

function normalizeCatalogFields(
  kind: CatalogAssetKind,
  input: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const fields = { ...(input ?? {}) };
  if (kind === 'project') {
    if (fields.name !== undefined) fields.name = cleanText(String(fields.name), 'name', 120);
    if (fields.purpose !== undefined) fields.purpose = cleanText(String(fields.purpose), 'purpose', 10_000);
    for (const key of ['user_constraints', 'protected_parent_ids'] as const) {
      if (fields[key] === undefined) continue;
      if (!Array.isArray(fields[key]) || fields[key].some((value) => typeof value !== 'string')) {
        throw new Error(`${key} must be an array of strings`);
      }
      const limit = key === 'user_constraints' ? 2_000 : 500;
      fields[key] = [...new Set((fields[key] as string[])
        .map((value) => cleanText(value, key.slice(0, -1), limit)))];
    }
  }
  return fields;
}

function durableRequestHash(input: Omit<CatalogWriteInput, 'idempotency_key'>): string {
  return createHash('sha256').update(stableJson(input)).digest('hex');
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Catalog records: write, read, compare, verify and move between stores.
export abstract class ServiceCatalog extends ServiceIndexJobs {
  async updateProjectContext(input: {
    project_id: string;
    name?: string;
    purpose?: string;
    user_constraints?: string[];
    protected_parent_ids?: string[];
    expected_revision?: number;
    idempotency_key?: string;
  }): Promise<ProjectRecord> {
    const project = await this.ensureProject(input.project_id);
    const currentRevision = project.project_profile_revision_id
      ? Number(project.project_profile_revision_id.match(/:v(\d+)$/)?.[1] ?? 0)
      : 0;
    await this.updateProjectProfile({
      ...input,
      expected_revision: input.expected_revision ?? currentRevision,
      idempotency_key: input.idempotency_key ?? `project-profile:${project.project_id}:${randomUUID()}`,
    });
    return await this.ensureProject(project.project_id);
  }

  async updateProjectProfile(input: {
    project_id: string;
    name?: string;
    purpose?: string;
    user_constraints?: string[];
    protected_parent_ids?: string[];
    expected_revision: number;
    idempotency_key: string;
  }): Promise<{ project: ProjectRecord; receipt: DurableWriteReceipt }> {
    const project = await this.ensureProject(input.project_id);
    const fields = {
      ...(input.expected_revision === 0 ? {
        name: project.name,
        ...(project.purpose ? { purpose: project.purpose } : {}),
        ...(project.user_constraints?.length ? { user_constraints: project.user_constraints } : {}),
        ...(project.protected_parent_ids?.length ? { protected_parent_ids: project.protected_parent_ids } : {}),
      } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
      ...(input.user_constraints !== undefined ? { user_constraints: input.user_constraints } : {}),
      ...(input.protected_parent_ids !== undefined ? { protected_parent_ids: input.protected_parent_ids } : {}),
    };
    if (!Object.keys(fields).length) throw new Error('project_update requires at least one profile field');
    const receipt = await this.writeCatalogRecordInternal({
      project_id: project.project_id,
      kind: 'project',
      operation: input.expected_revision === 0 ? 'create' : 'patch',
      asset_id: project.project_id,
      expected_revision: input.expected_revision,
      idempotency_key: input.idempotency_key,
      fields,
      protected: true,
      access_tier: 'hot',
    }, true);
    return { project: await this.ensureProject(project.project_id), receipt };
  }

  async exportCatalogSnapshot(projectIdValue: string): Promise<{
    path: string;
    sha256: string;
    catalog_generation: number;
    record_count: number;
    cutoff: string;
  }> {
    const project = await this.ensureProject(projectIdValue);
    const records: CatalogRecordReadback[] = [];
    let after: string | undefined;
    for (;;) {
      const assets = await this.store.listCatalogAssets(project.project_id, { after, limit: 100 });
      if (!assets.length) break;
      for (const asset of assets) {
        for (const revision of await this.store.listCatalogRevisions(project.project_id, asset.asset_id)) {
          const first = await this.store.getCatalogRecord(
            project.project_id,
            asset.asset_id,
            revision.revision,
            0,
            1024 * 1024,
          );
          if (!first) continue;
          let body = first.body ?? '';
          let offset = first.next_body_offset;
          while (offset !== undefined) {
            const next = await this.store.getCatalogRecord(
              project.project_id,
              asset.asset_id,
              revision.revision,
              offset,
              1024 * 1024,
            );
            if (!next) break;
            body += next.body ?? '';
            offset = next.next_body_offset;
          }
          records.push({ ...first, ...(first.revision.body_blob_id ? { body } : {}) });
        }
      }
      after = assets.at(-1)!.asset_id;
      if (assets.length < 100) break;
    }
    const cutoff = new Date().toISOString();
    const snapshot = {
      format: 'google-surf-catalog-v2',
      project,
      catalog_generation: project.catalog_generation ?? 0,
      cutoff,
      records,
    };
    const encoded = JSON.stringify(snapshot, null, 2);
    const sha256 = createHash('sha256').update(encoded).digest('hex');
    const directory = join(this.options.root, 'exports');
    await mkdir(directory, { recursive: true });
    const path = join(directory, `${project.project_id}-catalog-g${snapshot.catalog_generation}-${sha256.slice(0, 12)}.json`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, encoded, { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, path);
    return { path, sha256, catalog_generation: snapshot.catalog_generation, record_count: records.length, cutoff };
  }

  async importCatalogSnapshot(input: {
    project_id: string;
    path: string;
    expected_generation?: number;
    dry_run?: boolean;
    rollback?: boolean;
  }): Promise<Record<string, unknown>> {
    const project = await this.ensureProject(input.project_id);
    if (input.expected_generation !== undefined
      && input.expected_generation !== (project.catalog_generation ?? 0)) {
      throw new Error(`catalog generation conflict: expected ${input.expected_generation}, current ${project.catalog_generation ?? 0}`);
    }
    const snapshotBytes = await readFile(resolve(input.path));
    const snapshotSha256 = createHash('sha256').update(snapshotBytes).digest('hex');
    const payload = JSON.parse(snapshotBytes.toString('utf8')) as {
      format?: string;
      project?: ProjectRecord;
      records?: CatalogRecordReadback[];
    };
    if (!['google-surf-catalog-v1', 'google-surf-catalog-v2'].includes(payload.format ?? '')
      || !Array.isArray(payload.records)) {
      throw new Error('unsupported catalog snapshot');
    }
    const proposed = payload.records.filter((record) => record?.asset?.asset_id && record?.revision);
    const currentRevisionIds = new Set(payload.records
      .filter((record) => record.asset.current_revision_id === record.revision.revision_id)
      .map((record) => record.revision.revision_id));
    if (input.dry_run !== false) {
      return {
        dry_run: true,
        mode: input.rollback ? 'rollback' : 'import',
        revisions: proposed.length,
        current_records: currentRevisionIds.size,
        snapshot_sha256: snapshotSha256,
        project_id: project.project_id,
      };
    }
    const receipts: DurableWriteReceipt[] = [];
    const targetWasEmpty = !(await this.store.listCatalogAssets(project.project_id, { limit: 1 })).length;
    const applicable = targetWasEmpty
      ? proposed
      : proposed.filter((record) => currentRevisionIds.has(record.revision.revision_id));
    for (const record of applicable) {
      const existing = await this.store.getCatalogAsset(project.project_id, record.asset.asset_id);
      const restoreProfile = record.asset.kind === 'project' && record.asset.asset_id === project.project_id
        && record.asset.project_id === project.project_id && payload.project?.project_id === project.project_id;
      receipts.push(await this.writeCatalogRecordInternal({
        project_id: project.project_id,
        kind: record.asset.kind,
        operation: existing ? 'patch' : 'create',
        asset_id: record.asset.asset_id,
        expected_revision: existing?.current_revision ?? 0,
        idempotency_key: `catalog-${input.rollback ? 'rollback' : 'import'}:${snapshotSha256}:${record.revision.revision_id}:${project.catalog_generation ?? 0}`,
        body: record.body,
        fields: record.revision.fields,
        evidence_ids: record.revision.evidence_ids,
        artifact_references: record.revision.artifact_references,
        aliases: record.asset.aliases,
        protected: record.asset.protected,
        access_tier: record.asset.access_tier,
        set_current: record.asset.asset_id === payload.project?.current_plan_asset_id,
        missing_fields: record.revision.missing_fields,
        effective_at: record.revision.effective_at,
        source_sequence: record.revision.source_sequence,
        source_reference: record.revision.source_reference,
      }, restoreProfile));
    }
    const updated = await this.ensureProject(project.project_id);
    const journalId = createHash('sha256').update(
      `${input.rollback ? 'rollback' : 'import'}\0${project.project_id}\0${snapshotSha256}\0${project.catalog_generation ?? 0}`,
    ).digest('hex');
    await this.store.putCatalogMigrationJournal({
      journal_id: journalId,
      project_id: project.project_id,
      mode: input.rollback ? 'rollback' : 'import',
      snapshot_path: resolve(input.path),
      snapshot_sha256: snapshotSha256,
      snapshot_generation: payload.project?.catalog_generation ?? 0,
      catalog_generation_before: project.catalog_generation ?? 0,
      catalog_generation_after: updated.catalog_generation ?? 0,
      applied_revision_ids: receipts.map((receipt) => receipt.revision_id),
      preserved_post_snapshot_assets: !targetWasEmpty,
      created_at: new Date().toISOString(),
    });
    return {
      dry_run: false,
      mode: input.rollback ? 'rollback' : 'import',
      journal_id: journalId,
      records: receipts.length,
      snapshot_sha256: snapshotSha256,
      catalog_generation_before: project.catalog_generation ?? 0,
      catalog_generation_after: updated.catalog_generation ?? 0,
      preserved_post_snapshot_assets: !targetWasEmpty,
      receipts,
    };
  }

  async writeCatalogRecord(input: CatalogWriteInput): Promise<DurableWriteReceipt> {
    return await this.writeCatalogRecordInternal(input, false);
  }

  private async writeCatalogRecordInternal(input: CatalogWriteInput, updateProfile: boolean): Promise<DurableWriteReceipt> {
    const project = await this.ensureProject(input.project_id);
    if (!input.idempotency_key.trim()) throw new Error('idempotency_key required');
    if (input.kind === 'project' && !updateProfile && (!input.asset_id || input.asset_id === project.project_id)) {
      throw new Error('root project profile changes require project_update; use kind=track for a subarea');
    }
    const previousReceipt = await this.store.getOperationReceipt(project.project_id, input.idempotency_key);
    const assetIdValue = input.asset_id?.trim()
      || (input.kind === 'project' ? project.project_id : undefined)
      || previousReceipt?.record_id
      || `${project.project_id}:${input.kind}:${createHash('sha256').update(input.idempotency_key).digest('hex').slice(0, 32)}`;
    if (input.operation !== 'create' && !input.asset_id) throw new Error('asset_id required');
    if (input.body !== undefined && input.body_path) throw new Error('body and body_path cannot be combined');
    if (input.body !== undefined && Buffer.byteLength(input.body, 'utf8') > 64 * 1024 * 1024) {
      throw new Error('body exceeds 67108864 UTF-8 bytes; use body_path for a streamed versioned attachment');
    }
    if ((input.artifact_references?.length ?? 0) > 50_000) {
      throw new Error('artifact_references accepts at most 50000 entries per operation');
    }
    let bodyAttachment: { blob_id: string; byte_length: number } | undefined;
    if (input.body_path) {
      const path = resolve(input.body_path);
      const file = await stat(path);
      if (!file.isFile()) throw new Error('body_path must reference a regular file');
      if (file.size > 256 * 1024 * 1024) throw new Error('body_path exceeds 268435456 bytes');
      const hash = createHash('sha256');
      const decoder = new TextDecoder('utf-8', { fatal: true });
      for await (const chunk of createReadStream(path, { highWaterMark: 256 * 1024 })) {
        hash.update(chunk);
        decoder.decode(chunk, { stream: true });
      }
      decoder.decode();
      bodyAttachment = { blob_id: hash.digest('hex'), byte_length: file.size };
      await this.store.putContentBlobChunks(
        bodyAttachment.blob_id,
        bodyAttachment.byte_length,
        createReadStream(path, { highWaterMark: 256 * 1024 }),
      );
    }
    const missingFields = [...new Set(input.missing_fields ?? [])];
    const fields = normalizeCatalogFields(input.kind, input.fields);
    const { body_path: _bodyPath, fields: _fields, missing_fields: _missingFields, ...inputWithoutPath } = input;
    const normalized = {
      ...inputWithoutPath,
      project_id: project.project_id,
      asset_id: assetIdValue,
      fields,
      aliases: [...new Set(input.aliases ?? [])],
      evidence_ids: [...new Set(input.evidence_ids ?? [])],
      artifact_references: input.artifact_references ?? [],
      ...(input.missing_fields !== undefined || input.operation === 'create' ? { missing_fields: missingFields } : {}),
      ...(input.effective_at ? { effective_at: cleanTime(input.effective_at, 'effective_at') } : {}),
      ...(bodyAttachment ? { body_attachment: bodyAttachment } : {}),
    };
    let requestHash = durableRequestHash(normalized);
    if (previousReceipt && previousReceipt.request_hash !== requestHash) {
      const legacyHash = durableRequestHash({ ...normalized, fields: legacyCatalogFields(input.kind, fields),
        missing_fields: missingFields });
      if (previousReceipt.request_hash === legacyHash) requestHash = legacyHash;
    }
    const receipt = await this.store.commitCatalogRevision({
      ...normalized,
      asset_id: assetIdValue,
      idempotency_key: input.idempotency_key,
      request_hash: requestHash,
      update_project_profile: updateProfile,
    });
    try {
      if (receipt.changed && receipt.applied_this_request) await this.invalidateGraph(project.project_id, false);
      if (receipt.index_job_id) {
        const job = await this.store.getKnowledgeJob(receipt.index_job_id);
        if (job) this.scheduleCatalogIndex(job);
      }
    } catch (error) {
      return { ...receipt, post_commit_warning: { stage: 'index_scheduling',
        message: String(error).slice(0, 1000), retry_action: 'job_resume' } };
    }
    return receipt;
  }

  async getCatalogRecord(
    projectIdValue: string,
    recordId: string,
    revision?: number,
    bodyOffset = 0,
    bodyBytes = 64 * 1024,
    artifactOffset = 0,
    artifactLimit = 200,
  ): Promise<CatalogRecordReadback | SourceRecordReadback | DocumentRecordReadback | LegacyRecordReadback> {
    const project = await this.ensureProject(projectIdValue);
    const catalog = await this.store.getCatalogRecord(
      project.project_id,
      cleanText(recordId, 'record_id', 500),
      revision,
      bodyOffset,
      Math.min(Math.max(bodyBytes, 0), 1024 * 1024),
      Math.max(0, artifactOffset),
      Math.min(Math.max(artifactLimit, 1), 1_000),
    );
    if (catalog) return catalog;
    const source = await this.store.getProjectSourceRecord(
      project.project_id,
      cleanText(recordId, 'record_id', 500),
      bodyOffset,
      Math.min(Math.max(bodyBytes, 0), 1024 * 1024),
    );
    if (source) return source;
    const document = await this.store.getProjectDocumentRecord(
      project.project_id,
      cleanText(recordId, 'record_id', 500),
      bodyOffset,
      Math.min(Math.max(bodyBytes, 0), 1024 * 1024),
    );
    if (document) return document;
    return await this.getLegacyRecord(project, recordId, bodyOffset, bodyBytes);
  }

  private async getLegacyRecord(project: ProjectRecord, recordId: string, bodyOffset: number,
    bodyBytes: number): Promise<LegacyRecordReadback> {
    const [plan, experiment, decision, assertion, entity, ontology] = await Promise.all([
      this.store.getPlan(recordId),
      this.store.getExperiment(recordId),
      this.store.getDecision(recordId),
      this.store.getAssertion(recordId),
      this.store.getEntity(recordId),
      this.store.getOntologyTerm(recordId),
    ]);
    const matched = [
      ['plan', plan], ['experiment', experiment], ['decision', decision],
      ['assertion', assertion], ['entity', entity], ['ontology', ontology],
    ].find(([, value]) => value && (value as { project_id?: string }).project_id === project.project_id);
    if (!matched) throw new Error(`record not found in project: ${recordId}`);
    const [recordType, record] = matched as [string, Record<string, unknown>];
    const encoded = stableJson(record);
    const bytes = Buffer.from(encoded, 'utf8');
    let start = Math.max(0, Math.min(bodyOffset, bytes.length));
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
    let end = Math.min(bytes.length, start + Math.min(Math.max(bodyBytes, 0), 1024 * 1024));
    while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    const completeInline = start === 0 && end === bytes.length && bodyBytes > 0;
    return {
      legacy: true,
      record_type: recordType,
      record_id: recordId,
      ...(completeInline ? { record } : {}),
      ...(!completeInline && bodyBytes > 0
        ? { body: bytes.subarray(start, end).toString('utf8') } : {}),
      body_span: { start, end, total_bytes: bytes.length },
      ...(bodyBytes > 0 && end < bytes.length ? { next_body_offset: end } : {}),
      omitted_fields: completeInline ? [] : bodyBytes === 0 ? ['record', 'body'] : ['record'],
    };
  }

  async readProjectEvidence(projectIdValue: string, recordIdValue: string, queryValue: string,
    revision?: number): Promise<FocusedRecordReadback> {
    const project = await this.ensureProject(projectIdValue);
    const recordId = cleanText(recordIdValue, 'record_id', 500), query = cleanText(queryValue, 'query', 4_000);
    const catalog = await this.store.getCatalogRecord(project.project_id, recordId, revision, 0, 1024 * 1024, 0, 1);
    let text: string, title: string, url: string | undefined, map: unknown;
    let sourceKind: FocusedRecordReadback['source_kind'], totalBytes: number, truncated = false;
    if (catalog) {
      sourceKind = 'catalog';
      text = catalog.body ?? stableJson(catalog.revision.fields);
      title = String(catalog.revision.fields.title ?? catalog.revision.fields.name ?? catalog.asset.asset_id);
      totalBytes = catalog.body_span?.total_bytes ?? Buffer.byteLength(text, 'utf8');
      truncated = catalog.next_body_offset !== undefined;
    } else {
      if (revision !== undefined) throw new Error('record revision not found in project');
      const source = await this.store.getProjectEvidenceSource(project.project_id, recordId);
      if (source) {
        sourceKind = source.source_kind; text = source.text; title = source.title; url = source.url; map = source.source_map;
        totalBytes = Buffer.byteLength(text, 'utf8');
      } else {
        const legacy = await this.getLegacyRecord(project, recordId, 0, 1024 * 1024);
        sourceKind = 'legacy'; text = legacy.body ?? stableJson(legacy.record);
        title = `${legacy.record_type}: ${recordId}`; totalBytes = legacy.body_span.total_bytes;
        truncated = legacy.next_body_offset !== undefined;
      }
    }
    const cleanSpan = cleanCapturedSpan(text), cleaned = text.slice(cleanSpan.start, cleanSpan.end);
    if (cleaned !== text) {
      map = remapDocumentSourceMap(map, text, cleaned, cleanSpan.start, 0);
      text = cleaned;
    }
    if (text.length > MAX_RESEARCH_CAPTURE_CHARS) {
      const original = text; text = text.slice(0, MAX_RESEARCH_CAPTURE_CHARS); truncated = true;
      map = remapDocumentSourceMap(map, original, text, 0, 0);
    }
    const sourceMap = readDocumentSourceMap(map, text);
    const refsBudget = sourceMap ? Math.min(300, Math.floor(RANKED_SUMMARY_MAX_CHARS / 4)) : 0;
    const selected = selectDocumentEvidence(text, query, RANKED_SUMMARY_MAX_CHARS - refsBudget,
      [], sourceMap ? 'coherent' : 'balanced', sourceMap);
    const refs = sourceMap ? documentSourceRefs(sourceMap, text, selected.spans, refsBudget) : undefined;
    return { focused: true, project_id: project.project_id, record_id: recordId, source_kind: sourceKind,
      title: title.slice(0, 200), ...(url ? { url: url.slice(0, 2048) } : {}),
      ...(catalog ? { revision: catalog.revision.revision } : {}), body_handle: recordId,
      content: selected.text, captured_hash: selected.captured_hash, captured_length: selected.captured_length,
      capture_truncated: truncated, total_bytes: totalBytes,
      evidence_ranges: selected.spans.map(span => [span.start, span.end]), ...(refs ? { source_refs: refs } : {}) };
  }

  async getCatalogRecords(
    projectIdValue: string,
    recordIds: string[],
    options: {
      body_offset?: number;
      body_bytes?: number;
      artifact_offset?: number;
      artifact_limit?: number;
    } = {},
  ): Promise<Array<{ record_id: string; record?: Awaited<ReturnType<ServiceCatalog['getCatalogRecord']>>; error?: string }>> {
    if (!recordIds.length || recordIds.length > 100) throw new Error('record_ids accepts 1-100 entries');
    return await mapConcurrent([...new Set(recordIds)], 4, async (recordId) => {
      try {
        return {
          record_id: recordId,
          record: await this.getCatalogRecord(
            projectIdValue,
            recordId,
            undefined,
            options.body_offset,
            options.body_bytes,
            options.artifact_offset,
            options.artifact_limit,
          ),
        };
      } catch (error) {
        return { record_id: recordId, error: error instanceof Error ? error.message : String(error) };
      }
    });
  }

  async catalogTimeline(
    projectIdValue: string,
    options: { after?: string; before?: string; limit?: number } = {},
  ): Promise<{ events: CatalogTimelineEvent[]; next_cursor?: string }> {
    const project = await this.ensureProject(projectIdValue);
    const events = await this.store.listCatalogTimeline(project.project_id, options);
    return {
      events,
      ...(events.length === (options.limit ?? 50) ? { next_cursor: events.at(-1)!.recorded_at } : {}),
    };
  }

  async catalogDiff(
    projectIdValue: string,
    recordId: string,
    fromRevision: number,
    toRevision?: number,
  ): Promise<Record<string, unknown>> {
    const project = await this.ensureProject(projectIdValue);
    const asset = await this.store.getCatalogAsset(project.project_id, recordId);
    if (!asset) throw new Error(`record not found in project: ${recordId}`);
    const from = await this.store.getCatalogRecord(project.project_id, asset.asset_id, fromRevision);
    const to = await this.store.getCatalogRecord(
      project.project_id,
      asset.asset_id,
      toRevision ?? asset.current_revision,
    );
    if (!from || !to) throw new Error('revision not found');
    const keys = [...new Set([...Object.keys(from.revision.fields), ...Object.keys(to.revision.fields)])].sort();
    const fields = Object.fromEntries(keys.flatMap((key) => (
      stableJson(from.revision.fields[key]) === stableJson(to.revision.fields[key])
        ? [] : [[key, { before: from.revision.fields[key], after: to.revision.fields[key] }]]
    )));
    return {
      record_id: asset.asset_id,
      from_revision: from.revision.revision,
      to_revision: to.revision.revision,
      fields,
      body_changed: from.revision.body_blob_id !== to.revision.body_blob_id,
      evidence_added: to.revision.evidence_ids.filter((id) => !from.revision.evidence_ids.includes(id)),
      artifacts_added: to.revision.artifact_references.filter((item) => (
        !from.revision.artifact_references.some((prior) => stableJson(prior) === stableJson(item))
      )),
    };
  }

  async verifyCatalogRecord(
    projectIdValue: string,
    recordId: string,
    level: 'declared' | 'present' | 'hash_verified' | 'restore_tested' | 'replayed' = 'declared',
  ): Promise<Record<string, unknown>> {
    const readback = await this.getCatalogRecord(projectIdValue, recordId, undefined, 0, 1);
    if ('legacy' in readback) return { record_id: recordId, level: 'declared', legacy: true };
    if ('source' in readback) {
      const present = Boolean(readback.entry.content_hash && readback.body_span);
      return {
        record_id: readback.entry.entry_id,
        source: true,
        requested_level: level,
        content_hash: readback.entry.content_hash,
        complete: level === 'declared' || (level === 'present' && present),
        ...(level !== 'declared' && level !== 'present'
          ? { reason: `${level} requires a full source-body verification workflow` }
          : {}),
      };
    }
    if ('document' in readback) {
      const present = Boolean(readback.body_span);
      return {
        record_id: readback.record.document_id,
        document: true,
        requested_level: level,
        complete: level === 'declared' || (level === 'present' && present),
        ...(level !== 'declared' && level !== 'present'
          ? { reason: `${level} requires a full document-body verification workflow` }
          : {}),
      };
    }
    const order = ['declared', 'present', 'hash_verified', 'restore_tested', 'replayed'];
    const artifacts = await mapConcurrent(readback.revision.artifact_references, 4, async (artifact) => {
      const location = artifact.location ?? artifact.path;
      const declared = artifact.verification ?? 'declared';
      const payloadState = artifact.available === false
        ? 'remote_unavailable'
        : artifact.available === true ? 'declared_available' : 'unknown';
      if (level === 'declared') {
        return {
          artifact_id: artifact.artifact_id,
          location,
          payload_state: payloadState,
          declared_verification: declared,
          satisfies: true,
        };
      }
      if (!location || !isAbsolute(location) || artifact.member) {
        return {
          artifact_id: artifact.artifact_id,
          location,
          payload_state: payloadState,
          declared_verification: declared,
          satisfies: order.indexOf(declared) >= order.indexOf(level),
          verification_source: 'existing_receipt',
          ...(!artifact.member ? { reason: 'no absolute local path' }
            : { reason: 'archive member requires an archive restore verifier' }),
        };
      }
      try {
        const file = await stat(location);
        if (!file.isFile()) throw new Error('not a regular file');
        if (level === 'present') {
          return {
            artifact_id: artifact.artifact_id,
            location,
            payload_state: 'local_present',
            declared_verification: declared,
            observed_size: file.size,
            expected_size: artifact.size,
            satisfies: artifact.size === undefined || artifact.size === file.size,
            verification_source: 'live_local_file',
          };
        }
        if (level === 'hash_verified') {
          if (!artifact.content_hash) {
            return {
              artifact_id: artifact.artifact_id,
              location,
              payload_state: 'local_present',
              declared_verification: declared,
              observed_size: file.size,
              satisfies: false,
              reason: 'no expected content hash',
            };
          }
          const actualHash = await sha256File(location);
          const expectedHash = artifact.content_hash.replace(/^sha256:/i, '').toLowerCase();
          return {
            artifact_id: artifact.artifact_id,
            location,
            payload_state: 'local_present',
            declared_verification: declared,
            observed_size: file.size,
            expected_hash: expectedHash,
            observed_hash: actualHash,
            satisfies: actualHash === expectedHash,
            verification_source: 'live_local_file',
          };
        }
        return {
          artifact_id: artifact.artifact_id,
          location,
          payload_state: 'local_present',
          declared_verification: declared,
          satisfies: order.indexOf(declared) >= order.indexOf(level),
          verification_source: 'existing_receipt',
          reason: `${level} requires an external workflow and cannot be inferred from file presence`,
        };
      } catch (error) {
        return {
          artifact_id: artifact.artifact_id,
          location,
          payload_state: payloadState,
          declared_verification: declared,
          satisfies: false,
          reason: artifact.available === false
            ? 'payload is declared unavailable at the recorded remote location; manifest metadata is retained'
            : error instanceof Error ? error.message : String(error),
        };
      }
    });
    return {
      record_id: readback.asset.asset_id,
      revision: readback.revision.revision,
      requested_level: level,
      body_committed: Boolean(readback.revision.body_blob_id),
      artifacts,
      complete: artifacts.every((artifact) => artifact.satisfies),
    };
  }
}
