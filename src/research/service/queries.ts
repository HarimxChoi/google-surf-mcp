import { cleanAssertionContext } from '../answerEvidence.js';
import type { LocalSearchHit, ResearchSearchFilters } from '../contracts.js';
import { normalizeEntityName } from '../entities.js';
import { cleanText } from './common.js';
import { type RetrievalLane } from './types.js';

export function filterSearchHits(rows: LocalSearchHit[], filters?: ResearchSearchFilters): LocalSearchHit[] {
  if (!filters) return rows;
  return rows.filter((row) => {
    if (filters.source_families?.length && !filters.source_families.includes(row.source_family)) return false;
    if (filters.retrieval_lanes?.length
      && (!row.retrieval_family || !filters.retrieval_lanes.includes(row.retrieval_family))) return false;
    if (filters.kinds?.length && (!row.kind || !filters.kinds.includes(row.kind))) return false;
    if (filters.roles?.length && (!row.role || !filters.roles.includes(row.role))) return false;
    if (filters.recorded_after && (!row.recorded_at || row.recorded_at < filters.recorded_after)) return false;
    if (filters.recorded_before && (!row.recorded_at || row.recorded_at > filters.recorded_before)) return false;
    return true;
  });
}

export function tuneLocalQueries(primary: string, variants: string[] = []): string[] {
  const query = cleanText(primary, 'query', 400);
  const discovered = [
    ...[...query.matchAll(/"([^"\r\n]{2,200})"/g)].map((match) => match[1]),
    ...(query.match(/\b(?:10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+|https?:\/\/\S+|[A-Za-z][A-Za-z0-9]*(?:[_./:-][A-Za-z0-9]+)+|[A-Za-z]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[A-Za-z0-9-]*)\b/g) ?? []),
  ].map((value) => value.replace(/[),.;]+$/, ''));
  const selected: string[] = [];
  const seen = new Set<string>();
  for (const value of [query, ...variants, ...discovered]) {
    const cleaned = cleanText(value, 'query_variants', 400);
    const key = normalizeEntityName(cleaned);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    selected.push(cleaned);
    if (selected.length >= 20) break;
  }
  return selected;
}

export function retrievalLanes(filters?: ResearchSearchFilters): Set<RetrievalLane> {
  if (filters?.assertion_context) {
    if (!cleanAssertionContext(filters.assertion_context)) throw new Error('assertion_context needs at least one field');
    if (filters.retrieval_lanes && !filters.retrieval_lanes.includes('graph')) {
      throw new Error('assertion_context requires the graph retrieval lane');
    }
    return new Set(['graph']);
  }
  return new Set(filters?.retrieval_lanes ?? ['exact', 'bm25', 'vector', 'graph']);
}

export function isResearchQueryTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:query|transaction).*?(?:exceeded the timeout|timed out|timeout)/i.test(message);
}

export async function runRetrievalLane<T>(
  lane: RetrievalLane,
  degradedLanes: Set<RetrievalLane>,
  operation: () => Promise<T[]>,
): Promise<T[]> {
  try {
    return await operation();
  } catch (error) {
    if (!isResearchQueryTimeout(error)) throw error;
    degradedLanes.add(lane);
    return [];
  }
}

const OTHER_SCRIPT = /[^\P{L}\p{Script=Latin}]/u;

// Tells the caller how to find more when a question in another script came without an English wording.
export function wordingHint(questions: Array<{ query: string; query_variants?: string[] }>): string | undefined {
  const missing = questions.filter(({ query, query_variants = [] }) => OTHER_SCRIPT.test(query) && query_variants.every(value => OTHER_SCRIPT.test(value)));
  return missing.length ? 'Stored text is often English, but no English wording was searched. If the answer is missing, search once more with query_variants: '
    + 'an English version, and likely technical words or identifiers.' : undefined;
}

export const HANGUL = /\p{Script=Hangul}/u;
