import { createHash, randomUUID } from 'node:crypto';
import { RecordId, Table, type Surreal } from 'surrealdb';
import type {
  ArtifactReference, CatalogAccessTier, CatalogAssetKind, CatalogAssetRecord, CatalogRecordReadback,
  CatalogRevisionRecord, CatalogTimelineEvent, DurableWriteReceipt, KnowledgeJobRecord, ProjectRecord
} from '../contracts.js';
import { validateCatalogFields } from '../catalogFields.js';
import { graphRevisionFields } from '../graphProjection.js';
import { type RecordWithId, type CommitCatalogRevisionInput, withoutId, catalogRecordId, stableJson } from './common.js';
import { ProjectStore } from './projects.js';

function uniqueArtifacts(values: ArtifactReference[]): ArtifactReference[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = stableJson(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Catalog records with their revisions, texts and write receipts.
export abstract class CatalogStore extends ProjectStore {
  async getOperationReceipt(
    projectId: string,
    idempotencyKey: string,
  ): Promise<DurableWriteReceipt | undefined> {
    const db = await this.open();
    const value = await db.select<DurableWriteReceipt>(
      catalogRecordId('operation_receipt', `${projectId}\0${idempotencyKey}`),
    );
    return value ? withoutId(value as RecordWithId<DurableWriteReceipt>) : undefined;
  }

  async updateOperationReceipt(receipt: DurableWriteReceipt): Promise<DurableWriteReceipt> {
    const db = await this.open();
    const value = await db.upsert<DurableWriteReceipt>(
      catalogRecordId('operation_receipt', `${receipt.project_id}\0${receipt.idempotency_key}`),
    ).content(receipt as unknown as Record<string, unknown>);
    return withoutId(value as RecordWithId<DurableWriteReceipt>);
  }

  async putContentBlobChunks(
    blobId: string,
    byteLength: number,
    chunks: AsyncIterable<Buffer>,
  ): Promise<void> {
    const db = await this.open();
    const blobRecordId = catalogRecordId('content_blob', blobId);
    const existing = await db.select<{ complete?: boolean; byte_length?: number }>(blobRecordId);
    if (existing?.complete && existing.byte_length === byteLength) return;
    let chunkIndex = 0;
    for await (const chunk of chunks) {
      await db.upsert(catalogRecordId('content_blob_chunk', `${blobId}\0${chunkIndex}`)).content({
        blob_id: blobId,
        chunk_index: chunkIndex,
        byte_length: chunk.length,
        data_base64: chunk.toString('base64'),
      });
      chunkIndex++;
    }
    await db.upsert(blobRecordId).content({
      blob_id: blobId,
      encoding: 'utf-8',
      storage: 'chunks',
      byte_length: byteLength,
      chunk_bytes: 256 * 1024,
      chunk_count: chunkIndex,
      complete: true,
      created_at: new Date().toISOString(),
    });
  }

  async getOperationReceiptByJobId(jobId: string): Promise<DurableWriteReceipt | undefined> {
    const db = await this.open();
    const [rows] = await db.query<[DurableWriteReceipt[]]>(
      'SELECT * OMIT id FROM operation_receipt WHERE index_job_id = $job_id LIMIT 1',
      { job_id: jobId },
    ).collect();
    return rows[0];
  }

  async getCatalogAsset(projectId: string, assetOrAliasId: string): Promise<CatalogAssetRecord | undefined> {
    const db = await this.open();
    const direct = await db.select<CatalogAssetRecord>(catalogRecordId('catalog_asset', assetOrAliasId));
    if (direct && direct.project_id === projectId) {
      return withoutId(direct as RecordWithId<CatalogAssetRecord>);
    }
    const alias = await db.select<{ project_id: string; asset_id: string }>(
      catalogRecordId('catalog_alias', `${projectId}\0${assetOrAliasId}`),
    );
    if (!alias || alias.project_id !== projectId) return undefined;
    const resolved = await db.select<CatalogAssetRecord>(catalogRecordId('catalog_asset', alias.asset_id));
    return resolved ? withoutId(resolved as RecordWithId<CatalogAssetRecord>) : undefined;
  }

  async getCatalogRevision(
    revisionId: string,
  ): Promise<CatalogRevisionRecord | undefined> {
    const db = await this.open();
    const value = await db.select<CatalogRevisionRecord>(
      catalogRecordId('catalog_revision', revisionId),
    );
    return value
      ? await this.hydrateArtifactManifest(
        db,
        withoutId(value as RecordWithId<CatalogRevisionRecord>),
      )
      : undefined;
  }

  private async hydrateArtifactManifest(
    db: Surreal,
    revision: CatalogRevisionRecord,
  ): Promise<CatalogRevisionRecord> {
    if (!revision.artifact_manifest_id || revision.artifact_references?.length) return revision;
    const manifest = await db.select<{ references?: ArtifactReference[] }>(
      catalogRecordId('artifact_manifest', revision.artifact_manifest_id),
    );
    return {
      ...revision,
      artifact_references: manifest?.references ?? [],
    };
  }

  async commitCatalogRevision(input: CommitCatalogRevisionInput): Promise<DurableWriteReceipt> {
    const db = await this.open();
    const receiptId = catalogRecordId(
      'operation_receipt',
      `${input.project_id}\0${input.idempotency_key}`,
    );
    const previousReceipt = await db.select<DurableWriteReceipt>(receiptId);
    if (previousReceipt) {
      const receipt = withoutId(previousReceipt as RecordWithId<DurableWriteReceipt>);
      if (receipt.request_hash !== input.request_hash) {
        throw new Error('idempotency key conflict: the key was already committed with different content');
      }
      return { ...receipt, applied_this_request: false, idempotent_replay: true };
    }
    return await this.transaction(db, async (tx) => {
      const concurrentReceipt = await tx.select<DurableWriteReceipt>(receiptId);
      if (concurrentReceipt) {
        const receipt = withoutId(concurrentReceipt as RecordWithId<DurableWriteReceipt>);
        if (receipt.request_hash !== input.request_hash) {
          throw new Error('idempotency key conflict: the key was already committed with different content');
        }
        return { ...receipt, applied_this_request: false, idempotent_replay: true };
      }
      const assetId = catalogRecordId('catalog_asset', input.asset_id);
      const storedAsset = await tx.select<CatalogAssetRecord>(assetId);
      const currentAsset = storedAsset
        ? withoutId(storedAsset as RecordWithId<CatalogAssetRecord>)
        : undefined;
      if (input.operation !== 'create' && !currentAsset) {
        throw new Error(`asset not found: ${input.asset_id}`);
      }
      if (input.expected_revision !== undefined
        && input.expected_revision !== (currentAsset?.current_revision ?? 0)) {
        throw new Error(
          `revision conflict: expected ${input.expected_revision}, current ${currentAsset?.current_revision ?? 0}`,
        );
      }
      const prior = currentAsset
        ? await tx.select<CatalogRevisionRecord>(
          catalogRecordId('catalog_revision', currentAsset.current_revision_id),
        )
        : undefined;
      const previous = prior
        ? withoutId(prior as RecordWithId<CatalogRevisionRecord>)
        : undefined;
      if (input.operation === 'relocate') {
        const locationFields = new Set(['source_locator', 'path', 'location', 'current_location',
          'historical_locations', 'available', 'verification']);
        const changedConditions = Object.keys(input.fields ?? {}).filter(key => !locationFields.has(key)
          && stableJson(input.fields![key]) !== stableJson(previous?.fields[key]));
        if (changedConditions.length) throw new Error(`relocate only changes locations, not evaluation conditions: ${changedConditions.join(', ')}; use patch or correct`);
        if (input.body !== undefined || input.body_attachment) throw new Error('relocate cannot replace record content; use patch or correct');
      }
      let previousArtifactReferences = previous?.artifact_references ?? [];
      if (previous?.artifact_manifest_id && !previousArtifactReferences.length) {
        const manifest = await tx.select<{ references?: ArtifactReference[] }>(
          catalogRecordId('artifact_manifest', previous.artifact_manifest_id),
        );
        previousArtifactReferences = manifest?.references ?? [];
      }
      if (input.body !== undefined && input.body_attachment) {
        throw new Error('body and body_attachment cannot be combined');
      }
      const bodyBytes = input.body === undefined ? undefined : Buffer.from(input.body, 'utf8');
      const bodyBlobId = input.body_attachment?.blob_id ?? (bodyBytes
        ? createHash('sha256').update(bodyBytes).digest('hex')
        : previous?.body_blob_id);
      const submittedBodyBytes = input.body_attachment?.byte_length ?? bodyBytes?.length;
      const fields = input.operation === 'create' && !currentAsset
        ? { ...(input.fields ?? {}) }
        : { ...(previous?.fields ?? {}), ...(input.fields ?? {}) };
      validateCatalogFields(input.kind, fields, input.missing_fields ?? previous?.missing_fields ?? [],
        previous?.fields, input.operation === 'relocate');
      const evidenceIds = [...new Set([
        ...(previous?.evidence_ids ?? []),
        ...(input.evidence_ids ?? []),
      ])];
      const relocatingIds = new Set(input.operation === 'relocate'
        ? (input.artifact_references ?? []).map(reference => reference.artifact_id) : []);
      if (input.operation === 'relocate') {
        for (const reference of input.artifact_references ?? []) {
          const prior = previousArtifactReferences.find(row => row.artifact_id === reference.artifact_id);
          if (prior?.content_hash && reference.content_hash && prior.content_hash !== reference.content_hash) {
            throw new Error('relocate cannot change artifact content_hash; use a new artifact ID or a correction');
          }
        }
      }
      const artifactReferences = uniqueArtifacts([
        ...previousArtifactReferences.filter(reference => !relocatingIds.has(reference.artifact_id)),
        ...(input.artifact_references ?? []),
      ]);
      const artifactManifestId = artifactReferences.length
        ? createHash('sha256').update(stableJson(artifactReferences)).digest('hex')
        : undefined;
      const aliases = [...new Set([...(currentAsset?.aliases ?? []), ...(input.aliases ?? [])])];
      const missingFields = input.missing_fields ?? previous?.missing_fields ?? [];
      const protectedValue = input.protected ?? currentAsset?.protected ?? false;
      const accessTier: CatalogAccessTier = input.access_tier ?? currentAsset?.access_tier
        ?? (protectedValue || ['project', 'plan', 'task'].includes(input.kind) ? 'hot'
          : ['artifact', 'document'].includes(input.kind) ? 'cold' : 'warm');
      const changedFields = [
        ...(bodyBlobId !== previous?.body_blob_id ? ['body'] : []),
        ...(stableJson(fields) !== stableJson(previous?.fields ?? {}) ? Object.keys(input.fields ?? {}) : []),
        ...(stableJson(evidenceIds) !== stableJson(previous?.evidence_ids ?? []) ? ['evidence_ids'] : []),
        ...(stableJson(artifactReferences) !== stableJson(previousArtifactReferences)
          ? ['artifact_references'] : []),
        ...(stableJson(aliases) !== stableJson(currentAsset?.aliases ?? []) ? ['aliases'] : []),
        ...(protectedValue !== (currentAsset?.protected ?? false) ? ['protected'] : []),
        ...(accessTier !== currentAsset?.access_tier ? ['access_tier'] : []),
        ...(stableJson(missingFields) !== stableJson(previous?.missing_fields ?? []) ? ['missing_fields'] : []),
      ].filter((value, index, values) => values.indexOf(value) === index);
      const changed = !currentAsset || changedFields.length > 0
        || input.operation === 'correct'
        || input.effective_at !== previous?.effective_at
        || input.source_reference !== previous?.source_reference;
      if (input.operation === 'create' && currentAsset && changed) {
        throw new Error(`asset already exists with different content: ${input.asset_id}; use patch`);
      }
      const committedAt = new Date().toISOString();
      const operationId = randomUUID();
      const revisionNumber = changed ? (currentAsset?.current_revision ?? 0) + 1 : currentAsset!.current_revision;
      const revisionId = changed ? `${input.asset_id}:v${revisionNumber}` : currentAsset!.current_revision_id;
      const indexJobId = changed
        ? createHash('sha256').update(`catalog-index\0${input.project_id}\0${revisionId}`).digest('hex')
        : undefined;
      if (changed) {
        if (bodyBytes && bodyBlobId) {
          await tx.upsert(catalogRecordId('content_blob', bodyBlobId)).content({
            blob_id: bodyBlobId,
            encoding: 'utf-8',
            byte_length: bodyBytes.length,
            text: input.body,
            created_at: committedAt,
          });
        }
        if (artifactManifestId) {
          await tx.upsert(catalogRecordId('artifact_manifest', artifactManifestId)).content({
            manifest_id: artifactManifestId,
            reference_count: artifactReferences.length,
            references: artifactReferences,
            created_at: committedAt,
          });
          for (let index = 0; index < artifactReferences.length; index += 500) {
            const batch = artifactReferences.slice(index, index + 500);
            await tx.insert(new Table('artifact_record'), batch.map((reference) => ({
              id: catalogRecordId(
                'artifact_record',
                createHash('sha256').update(`${input.project_id}\0${reference.artifact_id}`).digest('hex'),
              ),
              project_id: input.project_id,
              artifact_id: reference.artifact_id,
              first_record_id: input.asset_id,
              first_seen_at: committedAt,
            }))).ignore();
            await tx.insert(new Table('artifact_location_observation'), batch.map((reference) => {
              const location = reference.location ?? reference.path;
              const observationKey = stableJson({
                project_id: input.project_id,
                artifact_id: reference.artifact_id,
                location,
                member: reference.member,
                content_hash: reference.content_hash,
                available: reference.available,
                verification: reference.verification,
              });
              return {
                id: catalogRecordId(
                  'artifact_location_observation',
                  createHash('sha256').update(observationKey).digest('hex'),
                ),
                project_id: input.project_id,
                artifact_id: reference.artifact_id,
                record_id: input.asset_id,
                revision_id: revisionId,
                ...(location ? { location } : {}),
                ...(reference.member ? { member: reference.member } : {}),
                ...(reference.size !== undefined ? { size: reference.size } : {}),
                ...(reference.media_type ? { media_type: reference.media_type } : {}),
                ...(reference.content_hash ? { content_hash: reference.content_hash } : {}),
                ...(reference.role ? { role: reference.role } : {}),
                ...(reference.available !== undefined ? { available: reference.available } : {}),
                verification: reference.verification ?? 'declared',
                observed_at: reference.observed_at ?? committedAt,
              };
            })).ignore();
          }
        }
        const revision: CatalogRevisionRecord = {
          revision_id: revisionId,
          asset_id: input.asset_id,
          project_id: input.project_id,
          kind: input.kind,
          revision: revisionNumber,
          operation: input.operation,
          ...(currentAsset ? { parent_revision_id: currentAsset.current_revision_id } : {}),
          ...(bodyBlobId ? { body_blob_id: bodyBlobId } : {}),
          body_bytes: submittedBodyBytes ?? previous?.body_bytes ?? 0,
          fields,
          evidence_ids: evidenceIds,
          artifact_references: [],
          ...(artifactManifestId ? {
            artifact_manifest_id: artifactManifestId,
            artifact_reference_count: artifactReferences.length,
          } : {}),
          changed_fields: changedFields,
          missing_fields: missingFields,
          ...(input.effective_at ? { effective_at: input.effective_at } : previous?.effective_at
            ? { effective_at: previous.effective_at } : {}),
          recorded_at: committedAt,
          ...(input.source_sequence !== undefined ? { source_sequence: input.source_sequence } : {}),
          ...(input.source_reference ? { source_reference: input.source_reference } : {}),
          ...(input.correction_reason ? { correction_reason: input.correction_reason } : {}),
        };
        const asset: CatalogAssetRecord = {
          asset_id: input.asset_id,
          project_id: input.project_id,
          kind: input.kind,
          status: currentAsset?.status ?? 'active',
          current_revision: revisionNumber,
          current_revision_id: revisionId,
          aliases,
          protected: protectedValue,
          access_tier: accessTier,
          created_at: currentAsset?.created_at ?? committedAt,
          updated_at: committedAt,
        };
        await tx.upsert(catalogRecordId('catalog_revision', revisionId))
          .content(revision as unknown as Record<string, unknown>);
        await tx.upsert(assetId).content(asset as unknown as Record<string, unknown>);
        const event: CatalogTimelineEvent = {
          event_id: operationId,
          project_id: input.project_id,
          asset_id: input.asset_id,
          revision_id: revisionId,
          revision: revisionNumber,
          kind: input.kind,
          operation: input.operation,
          ...(revision.effective_at ? { effective_at: revision.effective_at } : {}),
          recorded_at: committedAt,
          ...(revision.source_sequence !== undefined ? { source_sequence: revision.source_sequence } : {}),
          changed_fields: changedFields,
          ...(input.correction_reason ? { reason: input.correction_reason } : {}),
        };
        await tx.upsert(catalogRecordId('catalog_event', operationId))
          .content(event as unknown as Record<string, unknown>);
        for (const alias of aliases) {
          await tx.upsert(catalogRecordId('catalog_alias', `${input.project_id}\0${alias}`)).content({
            project_id: input.project_id,
            alias,
            asset_id: input.asset_id,
            updated_at: committedAt,
          });
        }
        const projectId = new RecordId('project', input.project_id);
        const project = await tx.select<ProjectRecord>(projectId);
        if (project) {
          await tx.update(projectId).merge({
            catalog_generation: Number(project.catalog_generation ?? 0) + 1,
            graph_dirty_at: committedAt,
            ...(input.kind === 'project' && input.update_project_profile && input.asset_id === input.project_id ? {
              project_profile_asset_id: input.asset_id,
              project_profile_revision_id: revisionId,
              ...(typeof fields.name === 'string' ? { name: fields.name } : {}),
              ...(typeof fields.purpose === 'string' ? { purpose: fields.purpose } : {}),
              ...(Array.isArray(fields.user_constraints)
                ? { user_constraints: fields.user_constraints } : {}),
              ...(Array.isArray(fields.protected_parent_ids)
                ? { protected_parent_ids: fields.protected_parent_ids } : {}),
            } : {}),
            ...(input.kind === 'plan' && input.set_current !== false ? {
              current_plan_asset_id: input.asset_id,
              current_plan_revision_id: revisionId,
            } : {}),
            updated_at: committedAt,
          });
        }
        const job: KnowledgeJobRecord = {
          job_id: indexJobId!,
          job_key: `retrieval_index\0${input.project_id}\0${revisionId}`,
          project_id: input.project_id,
          kind: 'retrieval_index',
          status: 'queued',
          source_hash: revisionId,
          schema_version: 'catalog-record-v1',
          algorithm_version: 'retrieval-v3-item-delta',
          affected_source_ids: [input.asset_id],
          attempts: 0,
          revision: 0,
          created_at: committedAt,
          updated_at: committedAt,
        };
        await tx.upsert(new RecordId('knowledge_job', indexJobId!))
          .content(job as unknown as Record<string, unknown>);
      }
      if (!changed && input.kind === 'plan' && input.set_current !== false) {
        const projectId = new RecordId('project', input.project_id);
        const project = await tx.select<ProjectRecord>(projectId);
        if (project && (project.current_plan_asset_id !== input.asset_id
          || project.current_plan_revision_id !== revisionId)) {
          await tx.update(projectId).merge({
            current_plan_asset_id: input.asset_id,
            current_plan_revision_id: revisionId,
            catalog_generation: Number(project.catalog_generation ?? 0) + 1,
            updated_at: committedAt,
          });
        }
      }
      const receipt: DurableWriteReceipt = {
        project_id: input.project_id,
        record_id: input.asset_id,
        revision: revisionNumber,
        revision_id: revisionId,
        operation_id: operationId,
        idempotency_key: input.idempotency_key,
        durability: 'committed',
        changed,
        applied_this_request: true,
        idempotent_replay: false,
        changed_fields: changedFields,
        ...(currentAsset ? { previous_revision: currentAsset.current_revision } : {}),
        ...(currentAsset ? { previous_revision_id: currentAsset.current_revision_id } : {}),
        stored_fields: [
          ...Object.keys(fields),
          ...(bodyBlobId ? ['body'] : []),
          ...(evidenceIds.length ? ['evidence_ids'] : []),
          ...(artifactReferences.length ? ['artifact_references'] : []),
        ],
        body_bytes_received: submittedBodyBytes ?? 0,
        body_bytes_stored: submittedBodyBytes ?? previous?.body_bytes ?? 0,
        artifact_references_received: input.artifact_references?.length ?? 0,
        artifact_references_stored: artifactReferences.length,
        omitted_fields: [],
        truncated: false,
        index_state: changed ? 'queued' : 'current',
        ...(indexJobId ? { index_job_id: indexJobId } : {}),
        readback: { action: 'get', record_id: input.asset_id },
        request_hash: input.request_hash,
        committed_at: committedAt,
      };
      await tx.upsert(receiptId).content(receipt as unknown as Record<string, unknown>);
      return receipt;
    });
  }

  async getCatalogRecord(
    projectId: string,
    assetOrAliasId: string,
    revisionNumber?: number,
    bodyStart = 0,
    bodyBytes = 64 * 1024,
    artifactStart = 0,
    artifactLimit = 200,
  ): Promise<CatalogRecordReadback | undefined> {
    const db = await this.open();
    const asset = await this.getCatalogAsset(projectId, assetOrAliasId);
    if (!asset) return undefined;
    let revision: CatalogRevisionRecord | undefined;
    if (revisionNumber === undefined) revision = await this.getCatalogRevision(asset.current_revision_id);
    else {
      const [rows] = await db.query<[CatalogRevisionRecord[]]>(
        `SELECT * OMIT id FROM catalog_revision
         WHERE asset_id = $asset_id AND revision = $revision LIMIT 1`,
        { asset_id: asset.asset_id, revision: revisionNumber },
      ).collect();
      revision = rows[0];
    }
    if (!revision) return undefined;
    revision = await this.hydrateArtifactManifest(db, revision);
    const artifactTotal = revision.artifact_references.length;
    const artifactOffset = Math.max(0, Math.min(artifactStart, artifactTotal));
    const artifactEnd = Math.min(artifactTotal, artifactOffset + Math.max(1, artifactLimit));
    revision = {
      ...revision,
      artifact_reference_count: revision.artifact_reference_count ?? artifactTotal,
      artifact_references: revision.artifact_references.slice(artifactOffset, artifactEnd),
    };
    let body: string | undefined;
    let bodySpan: CatalogRecordReadback['body_span'];
    let nextBodyOffset: number | undefined;
    const omittedFields: string[] = [];
    if (revision.body_blob_id) {
      if (bodyBytes === 0) {
        bodySpan = {
          start: Math.max(0, Math.min(bodyStart, revision.body_bytes)),
          end: Math.max(0, Math.min(bodyStart, revision.body_bytes)),
          total_bytes: revision.body_bytes,
        };
        omittedFields.push('body');
      }
    }
    if (revision.body_blob_id && bodyBytes > 0) {
      const blob = await db.select<{
        text?: string;
        storage?: 'chunks';
        byte_length: number;
        chunk_bytes?: number;
      }>(
        catalogRecordId('content_blob', revision.body_blob_id),
      );
      if (blob) {
        const totalBytes = blob.byte_length;
        let start = Math.max(0, Math.min(bodyStart, totalBytes));
        let bytes: Buffer;
        let localStart = start;
        if (blob.storage === 'chunks') {
          const chunkBytes = blob.chunk_bytes ?? 256 * 1024;
          const firstChunk = Math.floor(start / chunkBytes);
          const requestedEnd = Math.max(start, Math.min(start + bodyBytes, totalBytes));
          const lastChunk = Math.floor(Math.max(start, requestedEnd - 1) / chunkBytes);
          const [rows] = await db.query<[Array<{ chunk_index: number; data_base64: string }>]>(
            `SELECT chunk_index, data_base64 FROM content_blob_chunk
             WHERE blob_id = $blob_id AND chunk_index >= $first AND chunk_index <= $last
             ORDER BY chunk_index ASC`,
            { blob_id: revision.body_blob_id, first: firstChunk, last: lastChunk },
          ).collect();
          bytes = Buffer.concat(rows.map((row) => Buffer.from(row.data_base64, 'base64')));
          localStart = start - firstChunk * chunkBytes;
        } else {
          bytes = Buffer.from(blob.text ?? '', 'utf8');
        }
        while (start < totalBytes && (bytes[localStart] & 0xc0) === 0x80) {
          start++;
          localStart++;
        }
        let localEnd = Math.max(localStart, Math.min(localStart + bodyBytes, bytes.length));
        while (localEnd > localStart && start + localEnd - localStart < totalBytes
          && (bytes[localEnd] & 0xc0) === 0x80) localEnd--;
        const end = start + localEnd - localStart;
        body = bytes.subarray(localStart, localEnd).toString('utf8');
        bodySpan = { start, end, total_bytes: totalBytes };
        if (end < totalBytes) nextBodyOffset = end;
      }
    }
    return {
      asset,
      revision,
      ...(body !== undefined ? { body } : {}),
      ...(bodySpan ? { body_span: bodySpan } : {}),
      ...(nextBodyOffset !== undefined ? { next_body_offset: nextBodyOffset } : {}),
      artifact_span: { start: artifactOffset, end: artifactEnd, total: artifactTotal },
      ...(artifactEnd < artifactTotal ? { next_artifact_offset: artifactEnd } : {}),
      ...(omittedFields.length ? { omitted_fields: omittedFields } : {}),
    };
  }

  async listCurrentCatalogRevisions(
    projectId: string,
    kind: CatalogAssetKind,
    limit = 200,
  ): Promise<CatalogRevisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[CatalogRevisionRecord[]]>(
      `SELECT * OMIT id FROM catalog_revision
       WHERE project_id = $project_id AND kind = $kind
         AND revision_id IN (
           SELECT VALUE current_revision_id FROM catalog_asset
           WHERE project_id = $project_id AND kind = $kind AND status = 'active'
         )
       ORDER BY recorded_at ASC LIMIT $limit`,
      { project_id: projectId, kind, limit: Math.min(500, Math.max(1, limit)) },
    ).collect();
    return rows;
  }

  async listCatalogAssets(
    projectId: string,
    options: { kind?: CatalogAssetKind; after?: string; limit?: number } = {},
  ): Promise<CatalogAssetRecord[]> {
    const db = await this.open();
    const limit = Math.min(100, Math.max(1, options.limit ?? 20));
    const [rows] = await db.query<[CatalogAssetRecord[]]>(
      `SELECT * OMIT id FROM catalog_asset
       WHERE project_id = $project_id
         AND ($kind = NONE OR kind = $kind)
         AND ($after = NONE OR asset_id > $after)
       ORDER BY asset_id ASC LIMIT $limit`,
      { project_id: projectId, kind: options.kind, after: options.after, limit },
    ).collect();
    return rows;
  }

  async listCatalogRevisions(projectId: string, assetId: string): Promise<CatalogRevisionRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[CatalogRevisionRecord[]]>(
      `SELECT * OMIT id FROM catalog_revision
       WHERE project_id = $project_id AND asset_id = $asset_id
       ORDER BY revision ASC`,
      { project_id: projectId, asset_id: assetId },
    ).collect();
    return await Promise.all(rows.map(async (revision) => await this.hydrateArtifactManifest(db, revision)));
  }

  // Revisions carry only the fields the graph reads; they are fetched in pages so the rest is released at once.
  async listCatalogGraphRecords(projectId: string): Promise<{
    assets: CatalogAssetRecord[];
    revisions: CatalogRevisionRecord[];
  }> {
    const db = await this.open();
    const [assets] = await db.query<[CatalogAssetRecord[]]>(
      `SELECT * OMIT id FROM catalog_asset
       WHERE project_id = $project_id ORDER BY asset_id ASC`,
      { project_id: projectId },
    ).collect();
    const [ids] = await db.query<[Array<{ id: RecordId }>]>(
      `SELECT id, asset_id, revision FROM catalog_revision
       WHERE project_id = $project_id ORDER BY asset_id ASC, revision ASC`,
      { project_id: projectId },
    ).collect();
    const revisions: CatalogRevisionRecord[] = [];
    for (let index = 0; index < ids.length; index += 200) {
      const page = ids.slice(index, index + 200).map((row) => row.id);
      const [rows] = await db.query<[Array<CatalogRevisionRecord & { id: RecordId }>]>('SELECT * FROM $ids WHERE id != NONE', { ids: page }).collect();
      const byId = new Map(rows.map((row) => [String(row.id.id), row]));
      for (const id of page) {
        const row = byId.get(String(id.id));
        if (!row) continue;
        const { id: _id, ...revision } = row;
        revisions.push({ ...revision, fields: graphRevisionFields(revision.fields ?? {}) });
      }
    }
    return { assets, revisions };
  }

  async putCatalogMigrationJournal(record: Record<string, unknown> & { journal_id: string }): Promise<void> {
    const db = await this.open();
    await db.upsert(catalogRecordId('catalog_migration_journal', record.journal_id)).content(record);
  }

  async listCatalogTimeline(
    projectId: string,
    options: { after?: string; before?: string; limit?: number } = {},
  ): Promise<CatalogTimelineEvent[]> {
    const db = await this.open();
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));
    const [rows] = await db.query<[CatalogTimelineEvent[]]>(
      `SELECT * OMIT id FROM catalog_event
       WHERE project_id = $project_id
         AND ($after = NONE OR recorded_at > $after)
         AND ($before = NONE OR recorded_at <= $before)
       ORDER BY recorded_at ASC, source_sequence ASC, event_id ASC LIMIT $limit`,
      { project_id: projectId, after: options.after, before: options.before, limit },
    ).collect();
    return rows;
  }

  async findCatalogPlanAt(
    projectId: string,
    asOf: string,
  ): Promise<CatalogRecordReadback | undefined> {
    const db = await this.open();
    const [rows] = await db.query<[CatalogRevisionRecord[]]>(
      `SELECT * OMIT id FROM catalog_revision
       WHERE project_id = $project_id AND kind = 'plan'
         AND ((effective_at != NONE AND effective_at <= $as_of)
           OR (effective_at = NONE AND recorded_at <= $as_of))
       LIMIT 10000`,
      { project_id: projectId, as_of: asOf },
    ).collect();
    rows.sort((left, right) => {
      const leftTime = left.effective_at ?? left.recorded_at;
      const rightTime = right.effective_at ?? right.recorded_at;
      return rightTime.localeCompare(leftTime)
        || (right.source_sequence ?? -1) - (left.source_sequence ?? -1)
        || right.recorded_at.localeCompare(left.recorded_at)
        || right.revision_id.localeCompare(left.revision_id);
    });
    const selected = rows[0];
    return selected
      ? await this.getCatalogRecord(projectId, selected.asset_id, selected.revision, 0, 256 * 1024)
      : undefined;
  }
}
