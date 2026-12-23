import { createHash } from 'node:crypto';
import { BoundExcluded, BoundIncluded, RecordId, RecordIdRange, Table } from 'surrealdb';
import type {
  CodeRelationRecord, CodeSymbolRecord, DocumentRecordReadback, ProjectDocumentChunkRecord, ProjectDocumentRecord, ProjectRecord,
  ProjectSourceEntryRecord, ProjectSourceSnapshot, SourceRecordReadback
} from '../contracts.js';
import { readExtractionProvenance } from '../../extractionProvenance.js';
import { mapLimited } from '../anyWords.js';
import type { FunctionCard } from '../functionCards.js';
import { documentSourceRefs, readDocumentSourceMap, type DocumentSourceMap, type DocumentSourceRefs } from '../../documentSourceMap.js';
import { type RecordWithId, type CodeSourceManifestEntry, withoutId } from './common.js';
import { JobStore } from './jobs.js';

function utf8Page(text: string, requestedStart: number, requestedBytes: number): {
  body: string;
  span: { start: number; end: number; total_bytes: number };
  next?: number;
} {
  const bytes = Buffer.from(text, 'utf8');
  let start = Math.max(0, Math.min(Math.floor(requestedStart), bytes.length));
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  let end = Math.max(start, Math.min(start + Math.max(0, Math.floor(requestedBytes)), bytes.length));
  while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  return {
    body: bytes.subarray(start, end).toString('utf8'),
    span: { start, end, total_bytes: bytes.length },
    ...(end < bytes.length ? { next: end } : {}),
  };
}

// Files, documents, code structure and function texts.
export abstract class SourceStore extends JobStore {
  async replaceCodeStructure(
    projectId: string,
    snapshotId: string,
    symbols: CodeSymbolRecord[],
    relations: CodeRelationRecord[],
  ): Promise<void> {
    const db = await this.open();
    for (let index = 0; index < symbols.length; index += 1_000) {
      await db.insert(new Table('code_symbol'), symbols.slice(index, index + 1_000).map((symbol) => ({
        id: new RecordId('code_symbol', `${snapshotId}_${symbol.symbol_id}`),
        ...symbol,
        snapshot_id: snapshotId,
      }))).ignore();
    }
    for (let index = 0; index < relations.length; index += 1_000) {
      await db.insert(new Table('code_relation'), relations.slice(index, index + 1_000).map((relation) => ({
        id: new RecordId('code_relation', `${snapshotId}_${relation.relation_id}`),
        ...relation,
        snapshot_id: snapshotId,
      }))).ignore();
    }
    await db.update(new RecordId('project', projectId)).merge({
      active_code_snapshot_id: snapshotId,
      code_prune_pending: true,
      updated_at: new Date().toISOString(),
    });
  }

  async replaceFunctionCards(projectId: string, snapshotId: string, cards: FunctionCard[]): Promise<void> {
    const db = await this.open();
    for (let index = 0; index < cards.length; index += 500) {
      await db.insert<Record<string, unknown>>(new Table('code_card'), cards.slice(index, index + 500).map((card) => ({
        id: new RecordId('code_card', `${snapshotId}_${card.entry_id}_${card.start_line}_${card.name}`.slice(0, 400)),
        ...card, project_id: projectId, snapshot_id: snapshotId,
      }))).ignore();
    }
  }

  async completeFunctionCards(projectId: string, snapshotId: string): Promise<void> {
    const db = await this.open();
    await db.update(new RecordId('project', projectId)).merge({ function_cards_snapshot_id: snapshotId });
  }

  async listFunctionCards(projectId: string): Promise<{ snapshot_id: string; cards: FunctionCard[] } | undefined> {
    const db = await this.open();
    const snapshotId = (await this.getProject(projectId))?.function_cards_snapshot_id;
    if (!snapshotId) return undefined;
    // Record ids start with the snapshot and the file id, a hash. Four ranges at a time take a sixth of the time of one read by index.
    const starts = ['', ...'123456789abcdef'].map(digit => `${snapshotId}_${digit}`);
    type Values = [string, string, string, number, number, number, number, string | undefined, string, string];
    const pages = await mapLimited(starts, 4, async start => (await db.query<[Values[]]>(
      `SELECT VALUE [entry_id, path, name, start_line, end_line, span_start, span_end, content_hash, clone, text] FROM $range
       WHERE project_id = $project_id AND snapshot_id = $snapshot_id`,
      { range: new RecordIdRange('code_card', new BoundIncluded(start), new BoundExcluded(starts[starts.indexOf(start) + 1] ?? `${snapshotId}_\u{10ffff}`)),
        project_id: projectId, snapshot_id: snapshotId },
    ).collect())[0]);
    const cards = pages.flat().map(([entry_id, path, name, start_line, end_line, span_start, span_end, content_hash, clone, text]): FunctionCard => (
      { entry_id, path, name, start_line, end_line, span_start, span_end, content_hash, clone, text }));
    cards.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : left.start_line - right.start_line);
    return { snapshot_id: snapshotId, cards };
  }

  // The project keeps `code_prune_pending` until every row of older snapshots is gone, so an interrupted run continues later.
  async pruneCodeStructure(projectId: string, activeSnapshotId: string, stop: () => boolean = () => false): Promise<boolean> {
    const db = await this.open();
    for (const table of ['code_card', 'code_relation', 'code_symbol']) {
      if (stop()) return false;
      const [ids] = await db.query<[RecordId[]]>(
        `SELECT VALUE id FROM ${table} WHERE project_id = $project_id AND snapshot_id != $snapshot_id`,
        { project_id: projectId, snapshot_id: activeSnapshotId },
      ).collect();
      for (let index = 0; index < ids.length; index += 1_000) {
        if (stop()) return false;
        await db.query('DELETE $ids RETURN NONE', { ids: ids.slice(index, index + 1_000) }).collect();
      }
    }
    await db.update(new RecordId('project', projectId)).merge({ code_prune_pending: false });
    return true;
  }

  async listCodeSymbols(projectId: string): Promise<CodeSymbolRecord[]> {
    const db = await this.open();
    const project = await this.getProject(projectId);
    const snapshotId = project?.active_code_snapshot_id ?? project?.active_source_snapshot_id;
    if (!snapshotId) return [];
    const [rows] = await db.query<[CodeSymbolRecord[]]>(
      `SELECT * OMIT id, snapshot_id FROM code_symbol
       WHERE project_id = $project_id AND snapshot_id = $snapshot_id
       ORDER BY source_entry_id ASC, start_line ASC`,
      { project_id: projectId, snapshot_id: snapshotId },
    ).collect();
    return rows;
  }

  async listCodeRelations(projectId: string): Promise<CodeRelationRecord[]> {
    const db = await this.open();
    const project = await this.getProject(projectId);
    const snapshotId = project?.active_code_snapshot_id ?? project?.active_source_snapshot_id;
    if (!snapshotId) return [];
    const [rows] = await db.query<[CodeRelationRecord[]]>(
      `SELECT * OMIT id, snapshot_id FROM code_relation
       WHERE project_id = $project_id AND snapshot_id = $snapshot_id
       ORDER BY source_entry_id ASC, line ASC`,
      { project_id: projectId, snapshot_id: snapshotId },
    ).collect();
    return rows;
  }

  async upsertDocument(data: Record<string, unknown>): Promise<void> {
    const db = await this.open();
    await db.upsert(new RecordId('document', String(data.document_id))).merge(data);
  }

  async upsertMembership(data: Record<string, unknown>): Promise<void> {
    const db = await this.open();
    const id = `${data.project_id}_${data.document_id}`;
    const recordId = new RecordId('project_document', id);
    const existing = await db.select<Record<string, unknown>>(recordId);
    await db.upsert(recordId).merge({
      ...data,
      state: existing?.state === 'lexical_active' ? 'lexical_active' : data.state,
      added_at: existing?.added_at ?? data.added_at,
    });
    this.searchIndexes.documentTextChanged(String(data.project_id));
  }

  async getSourceSnapshot(snapshotId: string): Promise<ProjectSourceSnapshot | undefined> {
    const db = await this.open();
    const value = await db.select<ProjectSourceSnapshot>(
      new RecordId('project_source_snapshot', snapshotId),
    );
    return value ? withoutId(value as RecordWithId<ProjectSourceSnapshot>) : undefined;
  }

  async listProjectSourceSnapshots(projectId: string): Promise<ProjectSourceSnapshot[]> {
    const db = await this.open();
    const [rows] = await db.query<[ProjectSourceSnapshot[]]>(
      `SELECT * OMIT id FROM project_source_snapshot
       WHERE project_id = $project_id AND status = 'active' ORDER BY created_at ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async putSourceSnapshot(input: {
    project: ProjectRecord;
    snapshot: ProjectSourceSnapshot;
    entries: Array<Record<string, unknown> & { entry_id: string }>;
    bodies: Array<{ content_hash: string; text: string }>;
  }): Promise<{ reused: boolean; added: number; modified: number; removed: number }> {
    const db = await this.open();
    const snapshotId = new RecordId('project_source_snapshot', input.snapshot.snapshot_id);
    const existingSnapshot = await this.getSourceSnapshot(input.snapshot.snapshot_id);
    if (existingSnapshot && input.project.active_source_snapshot_id === input.snapshot.snapshot_id) {
      return {
        reused: true,
        added: 0,
        modified: 0,
        removed: 0,
      };
    }
    const [current] = await db.query<[Array<Record<string, unknown> & { entry_id: string }>]>(
      'SELECT * OMIT id FROM project_source_entry WHERE project_id = $project_id AND active = true',
      { project_id: input.project.project_id },
    ).collect();
    const before = new Map(current.map((entry) => [entry.entry_id, entry]));
    const after = new Map(input.entries.map((entry) => [entry.entry_id, { ...entry, active: true }]));
    const provisionalAdded = [...after.values()].filter((entry) => !before.has(entry.entry_id));
    const provisionalRemoved = [...before.values()].filter((entry) => !after.has(entry.entry_id));
    const uniqueByContentHash = (
      entries: Array<Record<string, unknown> & { entry_id: string }>,
    ): Map<string, Record<string, unknown> & { entry_id: string }> => {
      const grouped = new Map<string, Array<Record<string, unknown> & { entry_id: string }>>();
      for (const entry of entries) {
        const hash = typeof entry.source_hash === 'string' ? entry.source_hash
          : typeof entry.content_hash === 'string' ? entry.content_hash : undefined;
        if (!hash) continue;
        grouped.set(hash, [...(grouped.get(hash) ?? []), entry]);
      }
      return new Map([...grouped].flatMap(([hash, values]) => values.length === 1
        ? [[hash, values[0]]]
        : []));
    };
    const addedByHash = uniqueByContentHash(provisionalAdded);
    const removedByHash = uniqueByContentHash(provisionalRemoved);
    const movedFrom = new Map<string, Record<string, unknown> & { entry_id: string }>();
    const movedTo = new Map<string, Record<string, unknown> & { entry_id: string }>();
    for (const [hash, addedEntry] of addedByHash) {
      const removedEntry = removedByHash.get(hash);
      if (!removedEntry) continue;
      const oldRoot = String(removedEntry.root ?? '');
      const oldPath = String(removedEntry.path ?? '');
      const oldLocation = oldRoot ? `${oldRoot}/${oldPath}` : oldPath;
      addedEntry.aliases = [...new Set([
        ...((Array.isArray(addedEntry.aliases) ? addedEntry.aliases : []) as string[]),
        oldPath,
        oldLocation,
      ].filter(Boolean))];
      addedEntry.historical_locations = [...new Set([
        ...((Array.isArray(addedEntry.historical_locations)
          ? addedEntry.historical_locations : []) as string[]),
        oldLocation,
      ].filter(Boolean))];
      addedEntry.moved_from_entry_ids = [...new Set([
        ...((Array.isArray(addedEntry.moved_from_entry_ids)
          ? addedEntry.moved_from_entry_ids : []) as string[]),
        removedEntry.entry_id,
      ])];
      movedFrom.set(addedEntry.entry_id, removedEntry);
      movedTo.set(removedEntry.entry_id, addedEntry);
    }
    const signature = (entry: Record<string, unknown>): string => JSON.stringify({
      root: entry.root,
      path: entry.path,
      size: entry.size,
      modified_ms: entry.content_hash ? undefined : entry.modified_ms,
      kind: entry.kind,
      tracked: entry.tracked,
      entry_type: entry.entry_type,
      searchable: entry.searchable,
      sensitive: Boolean(entry.sensitive),
      unreadable: Boolean(entry.unreadable),
      content_hash: entry.content_hash,
      source_hash: entry.source_hash,
      parser_fingerprint: entry.parser_fingerprint,
      extraction_error: entry.extraction_error,
      experiment_key: entry.experiment_key,
      role: entry.role,
      aliases: entry.aliases,
      historical_locations: entry.historical_locations,
      moved_from_entry_ids: entry.moved_from_entry_ids,
    });
    const added = [...after.values()].filter((entry) => !before.has(entry.entry_id));
    const modified = [...after.values()].filter((entry) => {
      const previous = before.get(entry.entry_id);
      return previous && signature(previous) !== signature(entry);
    });
    const removed = [...before.values()].filter((entry) => !after.has(entry.entry_id));
    const pendingSnapshot = {
      ...input.snapshot,
      ...(input.project.active_source_snapshot_id
        ? { parent_snapshot_id: input.project.active_source_snapshot_id }
        : {}),
      added_count: added.length,
      modified_count: modified.length,
      removed_count: removed.length,
    };
    if (!existingSnapshot) {
      await db.create(snapshotId).content(pendingSnapshot as unknown as Record<string, unknown>);
    }
    for (let index = 0; index < input.bodies.length;) {
      const batch: Array<Record<string, unknown> & { id: RecordId }> = [];
      let bytes = 0;
      while (index < input.bodies.length && batch.length < 250) {
        const body = input.bodies[index];
        const size = Buffer.byteLength(body.text);
        if (batch.length && bytes + size > 4 * 1024 * 1024) break;
        batch.push({ id: new RecordId('source_body', body.content_hash), ...body });
        bytes += size;
        index++;
      }
      await db.insert(new Table('source_body'), batch).ignore();
    }
    const activatedAt = new Date().toISOString();
    const project = {
      ...input.project,
      active_source_snapshot_id: input.snapshot.snapshot_id,
      updated_at: activatedAt,
    };
    await this.transaction(db, async (tx) => {
      for (let index = 0; index < added.length; index += 200) {
        const batch = added.slice(index, index + 200).map((entry) => ({
          id: new RecordId('project_source_entry', `${input.project.project_id}_${entry.entry_id}`),
          ...entry,
          updated_snapshot_id: input.snapshot.snapshot_id,
        }));
        await tx.insert(new Table('project_source_entry'), batch);
      }
      for (const entry of modified) {
        await tx.upsert(new RecordId(
          'project_source_entry', `${input.project.project_id}_${entry.entry_id}`,
        )).content({ ...entry, updated_snapshot_id: input.snapshot.snapshot_id });
      }
      for (const entry of removed) {
        await tx.delete(new RecordId(
          'project_source_entry', `${input.project.project_id}_${entry.entry_id}`,
        ));
      }
      const changes: Array<{
        change: 'added' | 'modified' | 'removed';
        entry: Record<string, unknown> & { entry_id: string };
        before?: Record<string, unknown> & { entry_id: string };
      }> = [
        ...added.map((entry) => ({ change: 'added' as const, entry })),
        ...modified.map((entry) => ({
          change: 'modified' as const,
          entry,
          before: before.get(entry.entry_id),
        })),
        ...removed.map((entry) => ({ change: 'removed' as const, entry })),
      ];
      for (let index = 0; index < changes.length; index += 200) {
        const batch = changes.slice(index, index + 200).map((change) => ({
          id: new RecordId(
            'project_source_change',
            `${input.snapshot.snapshot_id}_${change.entry.entry_id}`,
          ),
          project_id: input.project.project_id,
          snapshot_id: input.snapshot.snapshot_id,
          entry_id: change.entry.entry_id,
          change: change.change,
          entry: change.entry,
          ...(change.before ? { before: change.before } : {}),
          ...(movedFrom.has(change.entry.entry_id)
            ? { moved_from_entry_id: movedFrom.get(change.entry.entry_id)!.entry_id }
            : {}),
          ...(movedTo.has(change.entry.entry_id)
            ? { moved_to_entry_id: movedTo.get(change.entry.entry_id)!.entry_id }
            : {}),
        }));
        await tx.insert(new Table('project_source_change'), batch).ignore();
      }
      await tx.update(snapshotId).merge({ status: 'active', activated_at: activatedAt });
      await tx.upsert(new RecordId('project', input.project.project_id)).content(project);
    });
    return { reused: false, added: added.length, modified: modified.length, removed: removed.length };
  }

  async putDocumentSourceMap(map: DocumentSourceMap): Promise<string> {
    if (!readDocumentSourceMap(map)) throw new Error('Invalid document source map');
    const id = createHash('sha256').update(JSON.stringify(map)).digest('hex');
    const db = await this.open();
    await db.upsert(new RecordId('document_source_map', id)).content({ ...map });
    return id;
  }

  async getDocumentSourceMap(id: string): Promise<DocumentSourceMap | undefined> {
    const db = await this.open();
    return readDocumentSourceMap(await db.select(new RecordId('document_source_map', id)));
  }

  protected async documentSourceMaps(ids: Array<string | undefined>): Promise<Map<string, DocumentSourceMap>> {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    if (!unique.length) return new Map();
    const db = await this.open();
    const [rows] = await db.query<[Array<DocumentSourceMap & { map_id: string }>]>(
      'SELECT *, record::id(id) AS map_id FROM $map_records',
      { map_records: unique.map(id => new RecordId('document_source_map', id)) },
    ).collect();
    return new Map(rows.flatMap(row => {
      const map = readDocumentSourceMap(row);
      return map ? [[row.map_id, map] as const] : [];
    }));
  }

  private async documentPageRefs(id: string | undefined, text: string,
    page: { body: string; span: { start: number } }): Promise<DocumentSourceRefs | undefined> {
    if (!id || !page.body) return undefined;
    const map = await this.getDocumentSourceMap(id);
    const start = Buffer.from(text, 'utf8').subarray(0, page.span.start).toString('utf8').length;
    return documentSourceRefs(map, text, [{ start, end: start + page.body.length }]);
  }

  async listProjectSourceEntries(projectId: string): Promise<ProjectSourceEntryRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[ProjectSourceEntryRecord[]]>(
      `SELECT entry_id, project_id, root, path, kind, entry_type, searchable,
        size, modified_ms, tracked, sensitive, unreadable,
        content_hash, source_hash, parser_fingerprint, source_map_id, text_bytes, extraction_provenance,
        extraction_quality, extraction_error, quality_reason, experiment_key, role, aliases, historical_locations,
        moved_from_entry_ids, updated_snapshot_id
       FROM project_source_entry
       WHERE project_id = $project_id AND active = true ORDER BY root ASC, path ASC`,
      { project_id: projectId },
    ).collect();
    return rows;
  }

  async getProjectSourceRecord(
    projectId: string,
    entryId: string,
    bodyStart = 0,
    bodyBytes = 64 * 1024,
  ): Promise<SourceRecordReadback | undefined> {
    const db = await this.open();
    const selected = await db.select<ProjectSourceEntryRecord & { active?: boolean }>(
      new RecordId('project_source_entry', `${projectId}_${entryId}`),
    );
    if (!selected || selected.project_id !== projectId || selected.active !== true) return undefined;
    const { active: _active, ...entry } = selected;
    if (!entry.content_hash || !entry.searchable || entry.sensitive) return { source: true, entry };
    if (bodyBytes === 0) {
      const bodySize = entry.text_bytes ?? entry.size;
      const start = Math.max(0, Math.min(bodyStart, bodySize));
      return {
        source: true,
        entry,
        body_span: { start, end: start, total_bytes: bodySize },
        omitted_fields: ['body'],
      };
    }
    const [bodies] = await db.query<[Array<{ text: string }>]>(
      'SELECT text FROM source_body WHERE content_hash = $content_hash LIMIT 1',
      { content_hash: entry.content_hash },
    ).collect();
    if (!bodies[0]) return { source: true, entry };
    const page = utf8Page(bodies[0].text, bodyStart, bodyBytes);
    const refs = await this.documentPageRefs(entry.source_map_id, bodies[0].text, page);
    return {
      source: true,
      entry,
      body: page.body,
      body_span: page.span,
      ...(refs ? { source_refs: refs } : {}),
      ...(page.next !== undefined ? { next_body_offset: page.next } : {}),
    };
  }

  async getProjectEvidenceSource(projectId: string, recordId: string): Promise<{
    source_kind: 'source' | 'document'; title: string; url: string; text: string; source_map?: DocumentSourceMap; chunk_set_id?: string;
  } | undefined> {
    const db = await this.open();
    const entry = await db.select<ProjectSourceEntryRecord & { active?: boolean }>(
      new RecordId('project_source_entry', `${projectId}_${recordId}`));
    if (entry?.project_id === projectId && entry.active === true) {
      if (!entry.searchable || entry.sensitive || !entry.content_hash) throw new Error('source is not eligible for focused search');
      const body = await db.select<{ text: string }>(new RecordId('source_body', entry.content_hash));
      if (!body || createHash('sha256').update(body.text).digest('hex') !== entry.content_hash) {
        throw new Error('source body is unavailable or changed; refresh the approved source before reading it');
      }
      return { source_kind: 'source', title: `${entry.root}/${entry.path}`,
        url: `surf://projects/${projectId}/files/${entry.entry_id}`, text: body.text,
        source_map: entry.source_map_id ? readDocumentSourceMap(await this.getDocumentSourceMap(entry.source_map_id), body.text) : undefined };
    }
    const membership = await db.select<{ project_id: string; document_id: string; state: string; active_chunk_set_id?: string;
      content_hash?: string; source_map_id?: string | null; title?: string; url?: string }>(
      new RecordId('project_document', `${projectId}_${recordId}`));
    if (!membership || membership.project_id !== projectId || membership.document_id !== recordId) return undefined;
    const document = await db.select<{ title?: string; canonical_url?: string; source_map_id?: string }>(new RecordId('document', recordId));
    if (!document) return undefined;
    const base = { source_kind: 'document' as const, title: membership.title ?? document.title ?? recordId,
      url: membership.url ?? document.canonical_url ?? '' };
    if (membership.state !== 'lexical_active') return { ...base, text: '' };
    const [chunks] = await db.query<[Array<{ chunk_index: number; text: string }>]>(
      `SELECT chunk_index, text FROM chunk WHERE document_id = $document_id
       AND chunk_set_id = ${membership.active_chunk_set_id ? '$chunk_set_id' : 'NONE'} ORDER BY chunk_index ASC`,
      { document_id: recordId, chunk_set_id: membership.active_chunk_set_id ?? null },
    ).collect();
    const text = chunks.map(chunk => chunk.text).join('');
    const contentHash = membership.content_hash ?? membership.active_chunk_set_id;
    if (contentHash && createHash('sha256').update(text).digest('hex') !== contentHash) {
      throw new Error('document snapshot changed or is incomplete; retry after capture finishes');
    }
    const mapId = membership.source_map_id === undefined ? document.source_map_id : membership.source_map_id;
    return { ...base, text, chunk_set_id: membership.active_chunk_set_id,
      source_map: mapId ? readDocumentSourceMap(await this.getDocumentSourceMap(mapId), text) : undefined };
  }

  // When the text that is searched now was written.
  async documentTextTime(documentId: string, chunkSetId?: string): Promise<string | undefined> {
    const [times] = await (await this.open()).query<[string[]]>(
      `SELECT VALUE updated_at FROM chunk WHERE document_id = $document_id AND chunk_set_id = ${chunkSetId ? '$chunk_set_id' : 'NONE'} LIMIT 1`,
      { document_id: documentId, ...(chunkSetId ? { chunk_set_id: chunkSetId } : {}) },
    ).collect();
    return times[0];
  }

  async listCodeSourceEntries(projectId: string, code = true): Promise<CodeSourceManifestEntry[]> {
    const db = await this.open();
    const [entries] = await db.query<[CodeSourceManifestEntry[]]>(
      `SELECT entry_id, path, root, tracked, size, content_hash FROM project_source_entry
       WHERE project_id = $project_id AND active = true AND searchable = true
         AND kind ${code ? '=' : '!='} 'source' AND content_hash != NONE`,
      { project_id: projectId },
    ).collect();
    const vendor = /(^|\/)(?:vendor|vendors|third_party|third-party|external|node_modules|llama[^/]*src)(\/|$)/i;
    entries.sort((a, b) => {
      const priority = (entry: typeof a): number => (
        entry.tracked || entry.root === 'repo'
          ? 0
          : vendor.test(entry.path.replace(/\\/g, '/')) ? 2 : 1
      );
      return priority(a) - priority(b) || a.path.localeCompare(b.path)
        || a.entry_id.localeCompare(b.entry_id);
    });
    return entries;
  }

  async loadCodeSourceBodies(entries: CodeSourceManifestEntry[]): Promise<Array<{
    source_entry_id: string;
    path: string;
    text: string;
    root: string;
    tracked: boolean;
    content_hash: string;
  }>> {
    const bodies = await this.fetchSourceBodies([...new Set(entries.map((entry) => entry.content_hash))]);
    const texts = new Map(bodies.map((body) => [body.content_hash, body.text]));
    return entries.flatMap((entry) => {
      const text = texts.get(entry.content_hash);
      return text === undefined ? [] : [{
        source_entry_id: entry.entry_id,
        path: entry.path,
        text,
        root: entry.root,
        tracked: entry.tracked,
        content_hash: entry.content_hash,
      }];
    });
  }

  async listCodeSourceBodies(projectId: string): Promise<{
    sources: Array<{
      source_entry_id: string;
      path: string;
      text: string;
      root: string;
      tracked: boolean;
    }>;
    deferred: number;
  }> {
    const entries = await this.listCodeSourceEntries(projectId);
    const sources = await this.loadCodeSourceBodies(entries);
    return { sources, deferred: entries.length - sources.length };
  }

  async listProjectSourceBodies(projectId: string): Promise<Array<{
    entry_id: string;
    path: string;
    root: string;
    content_hash: string;
    text: string;
    role?: ProjectSourceEntryRecord['role'];
    aliases?: string[];
  }>> {
    const db = await this.open();
    const [entries] = await db.query<[Array<{
      entry_id: string;
      path: string;
      root: string;
      content_hash: string;
      role?: ProjectSourceEntryRecord['role'];
      aliases?: string[];
    }>]>(
      `SELECT entry_id, path, root, content_hash, role, aliases FROM project_source_entry
       WHERE project_id = $project_id AND active = true AND searchable = true
         AND content_hash != NONE ORDER BY root ASC, path ASC`,
      { project_id: projectId },
    ).collect();
    const bodies = await this.readSourceBodies([...new Set(entries.map((entry) => entry.content_hash))]);
    return entries.flatMap((entry) => {
      const text = bodies.get(entry.content_hash)?.text;
      return text === undefined ? [] : [{ ...entry, text }];
    });
  }

  async listProjectDocuments(projectId: string, includeFirstText = true): Promise<ProjectDocumentRecord[]> {
    const db = await this.open();
    const [rows] = await db.query<[Array<ProjectDocumentRecord & { active_chunk_set_id?: string }>]>(
      `SELECT project_id, document_id, state, active_chunk_set_id,
        (SELECT VALUE exact_terms FROM ONLY type::record('document', $parent.document_id)) AS exact_terms,
        (SELECT VALUE role FROM ONLY type::record('document', $parent.document_id)) AS role,
        (SELECT VALUE title FROM ONLY type::record('document', $parent.document_id)) AS title,
        (SELECT VALUE canonical_url FROM ONLY type::record('document', $parent.document_id)) AS url,
        (SELECT VALUE scholar_id FROM ONLY type::record('document', $parent.document_id)) AS scholar_id
       FROM project_document WHERE project_id = $project_id ORDER BY document_id ASC`,
      { project_id: projectId },
    ).collect();
    const chunks = includeFirstText ? await this.listMembershipChunks(rows) : [];
    const firstText = new Map<string, string>();
    for (const chunk of chunks) {
      if (!firstText.has(chunk.document_id)) firstText.set(chunk.document_id, chunk.text);
    }
    return rows.map(({ active_chunk_set_id: _active, ...row }) => ({
      ...row, ...(includeFirstText ? { text: firstText.get(row.document_id) } : {}),
    }));
  }

  async getProjectDocumentRecord(
    projectId: string,
    documentId: string,
    bodyStart = 0,
    bodyBytes = 64 * 1024,
  ): Promise<DocumentRecordReadback | undefined> {
    const db = await this.open();
    const membership = await db.select<{
      project_id: string;
      document_id: string;
      state: 'lexical_active' | 'metadata_archive';
      active_chunk_set_id?: string;
      source_map_id?: string | null;
      extraction_provenance?: unknown;
      title?: string;
      url?: string;
    }>(new RecordId('project_document', `${projectId}_${documentId}`));
    if (!membership || membership.project_id !== projectId || membership.document_id !== documentId) {
      return undefined;
    }
    const document = await db.select<{
      title?: string;
      canonical_url?: string;
      scholar_id?: string;
      extraction_provenance?: unknown;
      source_map_id?: string;
    }>(new RecordId('document', documentId));
    if (!document) return undefined;
    const provenance = readExtractionProvenance(membership.extraction_provenance === undefined
      ? document.extraction_provenance : membership.extraction_provenance);
    const record: ProjectDocumentRecord = {
      project_id: projectId,
      document_id: documentId,
      state: membership.state,
      title: membership.title ?? document.title ?? documentId,
      url: membership.url ?? document.canonical_url ?? '',
      ...(document.scholar_id ? { scholar_id: document.scholar_id } : {}),
      ...(provenance ? { extraction_provenance: provenance } : {}),
    };
    if (membership.state !== 'lexical_active') return { document: true, record };
    const [chunks] = membership.active_chunk_set_id
      ? await db.query<[Array<{ chunk_index: number; text: string }>]>(
        `SELECT chunk_index, text FROM chunk
         WHERE document_id = $document_id AND chunk_set_id = $chunk_set_id
         ORDER BY chunk_index ASC`,
        { document_id: documentId, chunk_set_id: membership.active_chunk_set_id },
      ).collect()
      : await db.query<[Array<{ chunk_index: number; text: string }>]>(
        `SELECT chunk_index, text FROM chunk
         WHERE document_id = $document_id AND chunk_set_id = NONE
         ORDER BY chunk_index ASC`,
        { document_id: documentId },
      ).collect();
    if (!chunks.length) return { document: true, record };
    if (bodyBytes === 0) {
      const totalBytes = chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.text, 'utf8'), 0);
      const start = Math.max(0, Math.min(bodyStart, totalBytes));
      return {
        document: true,
        record,
        body_span: { start, end: start, total_bytes: totalBytes },
        omitted_fields: ['body'],
      };
    }
    const text = chunks.map((chunk) => chunk.text).join('');
    const page = utf8Page(text, bodyStart, bodyBytes);
    const mapId = membership.source_map_id === undefined ? document.source_map_id : membership.source_map_id;
    const refs = await this.documentPageRefs(mapId ?? undefined, text, page);
    return {
      document: true,
      record,
      body: page.body,
      body_span: page.span,
      ...(refs ? { source_refs: refs } : {}),
      ...(page.next !== undefined ? { next_body_offset: page.next } : {}),
    };
  }

  async listProjectDocumentChunks(projectId: string): Promise<ProjectDocumentChunkRecord[]> {
    const db = await this.open();
    const [memberships] = await db.query<[Array<{ document_id: string; active_chunk_set_id?: string }>]>(
      `SELECT document_id, active_chunk_set_id FROM project_document
       WHERE project_id = $project_id AND state = 'lexical_active' ORDER BY document_id ASC`,
      { project_id: projectId },
    ).collect();
    return await this.listMembershipChunks(memberships);
  }

  private async listMembershipChunks(
    memberships: Array<{ document_id: string; active_chunk_set_id?: string }>,
  ): Promise<ProjectDocumentChunkRecord[]> {
    const db = await this.open();
    const rows: ProjectDocumentChunkRecord[] = [];
    const active = new Map(memberships.map((row) => [row.document_id, row.active_chunk_set_id]));
    for (let offset = 0; offset < memberships.length; offset += 250) {
      const bindings: Record<string, string> = {};
      const predicates = memberships.slice(offset, offset + 250).map((row, index) => {
        bindings[`document_${index}`] = row.document_id;
        if (row.active_chunk_set_id) bindings[`set_${index}`] = row.active_chunk_set_id;
        return `(document_id = $document_${index} AND chunk_set_id = ${row.active_chunk_set_id ? `$set_${index}` : 'NONE'})`;
      });
      const [batch] = await db.query<[Array<ProjectDocumentChunkRecord & { chunk_set_id?: string }>]>(
        `SELECT document_id, chunk_index, chunk_set_id, title, url, text, content_hash FROM chunk
         WHERE ${predicates.join(' OR ')} ORDER BY document_id ASC, chunk_index ASC`,
        bindings,
      ).collect();
      for (const { chunk_set_id, ...chunk } of batch) {
        if (chunk_set_id === active.get(chunk.document_id)) rows.push(chunk);
      }
    }
    return rows;
  }
}
