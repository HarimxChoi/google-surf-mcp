import type { LocalSearchHit } from '../contracts.js';
import { normalizeEntityName } from '../entities.js';

export function fuseRankedGroups(
  groups: LocalSearchHit[][],
  limit: number,
  family?: LocalSearchHit['retrieval_family'],
  weights?: number[],
): LocalSearchHit[] {
  const ranked = new Map<string, { row: LocalSearchHit; score: number; order: number }>();
  let order = 0;
  for (const [groupIndex, rows] of groups.entries()) {
    const groupWeight = weights?.[groupIndex] ?? 1;
    rows.forEach((row, index) => {
      const key = row.url || row.document_id;
      const roleWeight = row.role === 'inventory' ? 0.75
        : row.role === 'method' || row.role === 'result' ? 1.1 : 1;
      const contribution = groupWeight * roleWeight / (60 + index + 1);
      const existing = ranked.get(key);
      if (existing) {
        existing.score += contribution;
        existing.row = {
          ...existing.row,
          record_id: existing.row.record_id ?? row.record_id,
          revision_id: existing.row.revision_id ?? row.revision_id,
          body_handle: existing.row.body_handle ?? row.body_handle,
          source_span: existing.row.source_span ?? row.source_span,
          index_freshness: existing.row.index_freshness ?? row.index_freshness,
          project_ids: [...new Set([...existing.row.project_ids, ...row.project_ids])].sort(),
          retrieval_families: [...new Set([
            ...(existing.row.retrieval_families ?? (existing.row.retrieval_family
              ? [existing.row.retrieval_family]
              : [])),
            ...(row.retrieval_families ?? (row.retrieval_family ? [row.retrieval_family] : [])),
          ])],
        };
      }
      else ranked.set(key, { row, score: contribution, order: order++ });
    });
  }
  return [...ranked.values()]
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map(({ row, score }) => ({
      ...row,
      score,
      ...(family ? { retrieval_family: family, retrieval_families: [family] } : {}),
    }));
}

// Weighted reciprocal rank fusion that joins the same item found under its document, record or page address.
// For lists whose scores mean the same: cosine similarity, or word scores of the same kind of text.
export function byScore(groups: LocalSearchHit[][], limit: number): LocalSearchHit[] {
  return groups.length === 1 ? groups[0].slice(0, limit)
    : groups.flat().sort((left, right) => (right.score ?? 0) - (left.score ?? 0)).slice(0, limit);
}

export function fuseWeighted(groups: Array<{ rows: LocalSearchHit[]; weight: number }>, limit: number, k = 10): LocalSearchHit[] {
  type Entry = { row: LocalSearchHit; score: number; order: number };
  const entries: Entry[] = [], owner = new Map<string, Entry>();
  for (const { rows, weight } of groups) {
    const counted = new Set<Entry>();
    rows.forEach((row, index) => {
      const keys = [row.url, row.document_id, row.record_id].filter((value): value is string => Boolean(value));
      let entry = keys.map(key => owner.get(key)).find(Boolean);
      if (!entry) { entry = { row, score: 0, order: entries.length }; entries.push(entry); }
      else if (!counted.has(entry)) entry.row = fuseRankedGroups([[entry.row], [{ ...row, url: entry.row.url, document_id: entry.row.document_id }]], 1)[0];
      for (const key of keys) if (!owner.has(key)) owner.set(key, entry);
      if (counted.has(entry)) return;
      counted.add(entry);
      entry.score += weight * (row.role === 'inventory' ? 0.75 : row.role === 'method' || row.role === 'result' ? 1.1 : 1) / (k + index + 1);
    });
  }
  return entries.sort((a, b) => b.score - a.score || a.order - b.order).slice(0, limit).map(({ row, score }) => ({ ...row, score }));
}

export function exactTitleFirst<T extends { title?: string; url?: string }>(query: string, rows: T[], enabled: boolean): T[] {
  if (!enabled) return rows;
  const key = normalizeEntityName(query);
  const url = query.trim().toLowerCase().replace(/\/+$/, '');
  if (!key) return rows;
  const hit = (row: T) => (row.title && normalizeEntityName(row.title) === key)
    || (row.url && row.url.trim().toLowerCase().replace(/\/+$/, '') === url);
  return [...rows.filter(hit), ...rows.filter((row) => !hit(row))];
}

export function preserveBoundedCandidates(
  bounded: LocalSearchHit[],
  expanded: LocalSearchHit[],
  limit: number,
): LocalSearchHit[] {
  const seen = new Set<string>();
  const selected: LocalSearchHit[] = [];
  for (const row of [...bounded, ...expanded]) {
    const key = row.url || row.document_id;
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(row);
    if (selected.length >= limit) break;
  }
  return selected;
}
