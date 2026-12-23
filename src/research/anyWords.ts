import { englishWords } from './koreanTerms.js';
import { tokens, WordTable } from './wordTable.js';

// Partial keyword matching: every content word is looked up on its own and the BM25 scores are summed,
// because one OR query over the full-text index takes minutes.
const STOP = new Set(('a an and are as at be but by can do does for from had has have how if in into is it its me my no not of on or our over so such '
  + 'that the their them then there these they this to use used using via vs was we were what when where which who why will with without you your '
  + 'about after all also any before between both each more most only other out per same some than through under up while').split(' '));
const PARTICLE = /(으로|에서|에게|까지|부터|과|와|을|를|이|가|은|는|의|에|로|도)$/u;

function forms(word: string): string[] {
  const out = [word];
  if (/^[a-z]+$/.test(word)) {
    if (word.length > 4 && word.endsWith('ies')) out.push(`${word.slice(0, -3)}y`);
    else if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) out.push(word.slice(0, -1));
    if (word.length > 5 && word.endsWith('ing')) out.push(word.slice(0, -3), `${word.slice(0, -3)}e`);
    if (word.length > 4 && word.endsWith('ed')) out.push(word.slice(0, -2), word.slice(0, -1));
  } else if (/^[가-힣]{3,}$/u.test(word) && PARTICLE.test(word)) out.push(word.replace(PARTICLE, ''));
  else {
    // An English word with a Korean ending, as in "GPU에서".
    const foreign = /^([a-z\d]+)[가-힣]+$/u.exec(word)?.[1];
    if (foreign) out.push(...forms(foreign));
  }
  return [...new Set(out)].filter(form => form.length > 1);
}

// One entry per content word, holding the spellings that count as that word.
// `english` lets a Korean word also match its English translations.
export function queryWords(query: string, limit = 14, english = false): string[][] {
  // A single term is an exact lookup (an identifier, a file name): all of its parts must match.
  const single = query.trim();
  if (single && !/\s/.test(single) && !(/^\p{L}+$/u.test(single) && !/\p{Ll}\p{Lu}/u.test(single))) return [[single]];
  const words = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const chosen = [...new Set(words)].filter(word => word.length > 1 && !STOP.has(word)).slice(0, limit);
  if (!english) return chosen.map(forms);
  return chosen.flatMap(word => {
    const [first = [], ...others] = englishWords(word);
    return [[...forms(word), ...first], ...others];
  });
}

export async function mapLimited<T, R>(items: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await run(items[index]); }
  }));
  return results;
}

// Sums, over the words, the best score among each word's spellings.
export function sumWordScores<T>(words: string[][], found: Map<string, T[]>, key: (row: T) => string | undefined, score: (row: T) => number) {
  const total = new Map<string, { row: T; score: number }>();
  for (const spellings of words) {
    const best = new Map<string, { row: T; score: number }>();
    for (const spelling of spellings) for (const row of found.get(spelling) ?? []) {
      const id = key(row);
      if (id === undefined) continue;
      const value = score(row), prior = best.get(id);
      if (!prior || prior.score < value) best.set(id, { row, score: value });
    }
    for (const [id, entry] of best) {
      const prior = total.get(id);
      if (prior) prior.score += entry.score; else total.set(id, entry);
    }
  }
  return [...total.entries()].sort((left, right) => right[1].score - left[1].score || (left[0] < right[0] ? -1 : 1));
}

// In-memory word index over file paths; paths are not part of the full-text index.
export class PathIndex {
  private readonly words = new Map<string, string[]>();
  private readonly files = new Set<string>();
  constructor(private readonly size: number, entries: Iterable<{ content_hash: string; path: string }>) {
    for (const { content_hash, path } of entries) {
      this.files.add(content_hash);
      const text = path.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
      for (const word of new Set(text.match(/\p{L}+|\p{N}+/gu) ?? [])) {
        const list = this.words.get(word);
        if (list) list.push(content_hash); else this.words.set(word, [content_hash]);
      }
    }
  }

  has(contentHash: string): boolean { return this.files.has(contentHash); }

  lookup(word: string): Array<{ content_hash: string; score: number }> {
    const parts = tokens(word).map(part => new Set(this.words.get(part) ?? []));
    const list = parts.length ? [...parts[0]].filter(hash => parts.every(part => part.has(hash))) : [];
    const weight = Math.log(1 + (this.size - list.length + 0.5) / (list.length + 0.5));
    return list.map(content_hash => ({ content_hash, score: Math.max(weight, 0) }));
  }
}

// Compact in-memory BM25 index: one posting list per word in flat typed arrays.
export interface WordIndexState {
  size: number; ids: Map<string, number>; offsets: Uint32Array; rows: Uint32Array; counts: Uint8Array; lengths: Uint32Array; average: number;
}

export class WordIndex {
  private readonly ids: Map<string, number>;
  private readonly offsets: Uint32Array;
  private readonly rows: Uint32Array;
  private readonly counts: Uint8Array;
  private readonly lengths: Uint32Array;
  private readonly average: number;

  static restore(state: WordIndexState): WordIndex { return Object.assign(Object.create(WordIndex.prototype) as WordIndex, state); }

  get state(): WordIndexState {
    const { size, ids, offsets, rows, counts, lengths, average } = this;
    return { size, ids, offsets, rows, counts, lengths, average };
  }

  constructor(private readonly size: number, text: (row: number) => string | undefined) {
    this.lengths = new Uint32Array(size);
    const table = new WordTable(), frequency: number[] = [], last: number[] = [];
    let pairs = new Uint32Array(1 << 20), used = 0, total = 0, filled = 0;
    for (let row = 0; row < size; row++) {
      const value = text(row);
      if (!value) continue;
      const before = used;
      let length = 0;
      table.read(value, id => {
        length++;
        if (id === frequency.length) { frequency.push(0); last.push(-1); }
        // The last pair of this word belongs to this text when it was added after the text began.
        if (last[id] >= before) { pairs[last[id] * 3 + 2]++; return; }
        if ((used + 1) * 3 > pairs.length) { const grown = new Uint32Array(pairs.length * 2); grown.set(pairs); pairs = grown; }
        pairs[used * 3] = id; pairs[used * 3 + 1] = row; pairs[used * 3 + 2] = 1;
        last[id] = used++; frequency[id]++;
      });
      this.lengths[row] = length; total += length; filled++;
    }
    this.ids = table.words();
    this.average = total / Math.max(1, filled);
    this.offsets = new Uint32Array(this.ids.size + 1);
    for (let id = 0; id < frequency.length; id++) this.offsets[id + 1] = this.offsets[id] + frequency[id];
    this.rows = new Uint32Array(used); this.counts = new Uint8Array(used);
    const next = this.offsets.slice();
    for (let pair = 0; pair < used; pair++) {
      const slot = next[pairs[pair * 3]]++;
      this.rows[slot] = pairs[pair * 3 + 1]; this.counts[slot] = Math.min(255, pairs[pair * 3 + 2]);
    }
  }

  get bytes(): number { return this.offsets.byteLength + this.rows.byteLength + this.counts.byteLength + this.lengths.byteLength + this.ids.size * 60; }

  private frequency(token: string): number {
    const id = this.ids.get(token);
    return id === undefined ? 0 : this.offsets[id + 1] - this.offsets[id];
  }

  // Best rows for the words; a word that splits into several tokens (q4 = q + 4) needs all of them.
  // `base` supplies the word weights when this index only holds the few texts added after `base` was built.
  search(words: string[][], limit: number, allowed?: (row: number) => boolean, base: WordIndex = this): Array<{ row: number; score: number }> {
    const size = base.size + (base === this ? 0 : this.size), average = base === this ? this.average : base.average || this.average;
    const total = new Map<number, number>();
    for (const spellings of words) {
      const best = new Map<number, number>();
      for (const spelling of spellings) {
        let scores: Map<number, number> | undefined;
        for (const token of new Set(tokens(spelling))) {
          const id = this.ids.get(token), found = new Map<number, number>();
          if (id !== undefined) {
            const start = this.offsets[id], end = this.offsets[id + 1], df = end - start + (base === this ? 0 : base.frequency(token));
            const idf = Math.log(1 + (size - df + 0.5) / (df + 0.5));
            for (let slot = start; slot < end; slot++) {
              const row = this.rows[slot], count = this.counts[slot];
              if (scores && !scores.has(row)) continue;
              found.set(row, (scores?.get(row) ?? 0) + idf * count * 2.2 / (count + 1.2 * (0.25 + 0.75 * this.lengths[row] / average)));
            }
          }
          scores = found;
        }
        for (const [row, score] of scores ?? []) if (score > (best.get(row) ?? 0)) best.set(row, score);
      }
      for (const [row, score] of best) total.set(row, (total.get(row) ?? 0) + score);
    }
    // A rare word weighs more in a larger index. Dividing by the largest possible weight makes scores of different projects comparable.
    const largest = Math.log(2 + 2 * base.size);
    return [...total].filter(([row]) => !allowed || allowed(row)).map(([row, score]) => ({ row, score: score / largest }))
      .sort((left, right) => right.score - left.score || left.row - right.row).slice(0, limit);
  }
}

// Score of the best run of `size` lines: finds one matching function inside a long file.
export function bestPassage(text: string, words: string[][], weights: number[], size = 30): number {
  const forms = words.map(spellings => spellings.map(tokens).filter(parts => parts.length));
  const hits: Array<[line: number, word: number]> = [];
  for (const [number, line] of text.split('\n').entries()) {
    const present = new Set(tokens(line.slice(0, 4_000)));
    if (present.size) forms.forEach((spellings, word) => {
      if (spellings.some(parts => parts.every(part => present.has(part)))) hits.push([number, word]);
    });
  }
  const counts = words.map(() => 0);
  let left = 0, best = 0;
  for (const [number, word] of hits) {
    counts[word]++;
    while (hits[left][0] <= number - size) counts[hits[left++][1]]--;
    best = Math.max(best, counts.reduce((sum, count, index) => sum + weights[index] * count * 2.2 / (count + 1.2), 0));
  }
  return best;
}
