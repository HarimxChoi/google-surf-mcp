// Switches for comparing storage and search variants. Normal use sets none of them.
const on = (name: string, fallback = false): boolean => process.env[name] === undefined || process.env[name] === ''
  ? fallback : process.env[name] === '1';

// `compacted` is the store's own state (compactMarker.ts); an explicit environment value overrides it.
export const exp = {
  ftSeeds: () => process.env.SURF_EXP_FT_SEEDS === '1',
  seedFirst: () => process.env.SURF_EXP_SEED_FIRST === '1',
  // SURF_EXP_FT_OR: '1' = OR matching everywhere, 'graph' = only in the graph search index.
  ftMatch: (scope: 'graph' | 'text' = 'text') => process.env.SURF_EXP_FT_OR === '1'
    || (scope === 'graph' && process.env.SURF_EXP_FT_OR === 'graph') ? '@0,OR@' : '@0@',
  recordText: () => process.env.SURF_EXP_RECORD_TEXT === '1',
  symbolText: () => process.env.SURF_EXP_SYMBOL_TEXT === '1',
  // One text per function (functionCards.ts): 'words', 'vectors' or 'both'.
  functionWords: (): boolean => ['words', 'both'].includes(process.env.SURF_EXP_FUNCTION_CARDS ?? ''),
  functionVectors: (): boolean => ['vectors', 'both'].includes(process.env.SURF_EXP_FUNCTION_CARDS ?? ''),
  // How many further caller-supplied variants are also searched by their words, and the merge weight of those lists.
  wordVariants: (): number => Math.max(0, Number(process.env.SURF_EXP_WORD_VARIANTS ?? 0) || 0),
  wordVariantWeight: (): number => Math.max(0, Number(process.env.SURF_EXP_WORD_VARIANT_WEIGHT ?? 1) || 0),
  // Exact names, in-memory word indexes and exact document vectors; whole-sentence BM25 and graph expansion only on request.
  slimLanes: (): boolean => process.env.SURF_EXP_SLIM_LANES === '1',
  vectorDocumentsOnly: (): boolean => process.env.SURF_EXP_VECTOR_DOCUMENTS_ONLY === '1',
  functionVectorChars: (): number => Number(process.env.SURF_EXP_FUNCTION_VECTOR_CHARS) || 800,
  stableSearchRows: (compacted = false): boolean => on('SURF_EXP_STABLE_SEARCH_ROWS', compacted),
  cleanSearchText: (): boolean => process.env.SURF_EXP_CLEAN_SEARCH_TEXT === '1',
  currentRevisionsOnly: (): boolean => process.env.SURF_EXP_CURRENT_REVISIONS_ONLY === '1',
  hnswType: (): string => (process.env.SURF_EXP_HNSW_TYPE ?? 'F32').toUpperCase() === 'F16' ? 'F16' : 'F32',
  titleTwin: (): '' | 'link' | 'fold' => {
    const value = process.env.SURF_EXP_TITLE_TWIN;
    return value === 'link' || value === 'fold' ? value : '';
  },
  // Joins hits that show the same work (identity.ts) before the lists are merged.
  identityGroups: (): boolean => process.env.SURF_EXP_IDENTITY_GROUPS === '1',
  similarK: (): number => Math.max(0, Math.floor(Number(process.env.SURF_EXP_SIMILAR_K ?? 0) || 0)),
  // In-memory graph cache limit in MB; unset keeps the service option.
  graphCacheBytes: (): number | undefined => Number(process.env.SURF_EXP_GRAPH_CACHE_MB) * 1024 * 1024 || undefined,
  // '1' restores the original in-database membership filter and project-filtered kNN, for comparison.
  legacyLanes: (): boolean => process.env.SURF_EXP_LEGACY_LANES === '1',
  // Partial keyword matching over documents, code files and graph records, with weighted fusion (anyWords.ts).
  anyWords: (compacted = false): boolean => on('SURF_EXP_ANY_WORDS', compacted),
  anyWordsLimit: (): number | undefined => Number(process.env.SURF_EXP_ANY_LIMIT) || undefined,
  // Rescore the best code files of the partial-match list by their best passage.
  passages: (compacted = false): boolean => on('SURF_EXP_PASSAGES', compacted),
  // Merge weight of fragments the service pulls out of the question itself, relative to caller-supplied variants.
  fragmentWeight: (compacted = false): number => Math.max(0, Number(process.env.SURF_EXP_FRAGMENT_WEIGHT ?? (compacted ? 0.25 : 1)) || 0),
  graphWeight: (): number => Math.max(0, Number(process.env.SURF_EXP_GRAPH_WEIGHT ?? 1) || 1),
  titleBoost: (): boolean => process.env.SURF_EXP_TITLE_BOOST === '1',
  similarMin: (): number => Number(process.env.SURF_EXP_SIMILAR_MIN ?? 0.85) || 0.85,
};

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_HEX = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,}\b/gi;

export function cleanIndexText(value: string): string {
  return value.replace(UUID, ' ').replace(LONG_HEX, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

export function flattenFields(value: unknown, prefix = '', out: string[] = []): string[] {
  if (value === null || value === undefined) return out;
  if (Array.isArray(value)) {
    if (value.every(item => item === null || typeof item !== 'object')) out.push(`${prefix}: ${value.join(', ')}`);
    else for (const item of value) flattenFields(item, prefix, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) flattenFields(item, prefix ? `${prefix}.${key}` : key, out);
    return out;
  }
  out.push(`${prefix}: ${String(value)}`);
  return out;
}
