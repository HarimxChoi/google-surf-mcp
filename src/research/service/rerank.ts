import { createHash } from 'node:crypto';
import { cosineSimilarity, embeddingIndexKey, validateEmbeddingBatch } from '../dense.js';
import { ensureNotAborted, stableJson } from './common.js';
import { ServiceLaneSearch } from './searchLanes.js';

// Puts the best candidates in order by comparing their texts with the question.
export abstract class ServiceRerank extends ServiceLaneSearch {
  private async embedRerankPassages(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    if (!this.options.enabled || !this.store.isOpen()) return await this.embeddings.embedPassages(texts);
    const memory = this.embeddings.cachedPassages?.(texts) ?? new Map<number, number[]>();
    if (memory.size === texts.length) return texts.map((_, index) => memory.get(index)!);
    const model = embeddingIndexKey(this.embeddings);
    const keys = texts.map(text => createHash('sha256').update(stableJson({
      model, dimensions: this.embeddings.dimensions(), normalization: 'rerank-passage-v1',
      text_hash: createHash('sha256').update(text).digest('hex'),
    })).digest('hex'));
    const cached = new Map([...memory].map(([index, vector]) => [keys[index], vector]));
    let cacheAvailable = true;
    try {
      for (const [key, vector] of await this.store.cachedEmbeddings(keys.filter(key => !cached.has(key)))) {
        cached.set(key, vector);
      }
    }
    catch { cacheAvailable = false; }
    for (const [key, vector] of cached) {
      if (vector.length !== this.embeddings.dimensions() || vector.some(value => !Number.isFinite(value))) cached.delete(key);
    }
    const missing = new Map(keys.flatMap((key, index) => cached.has(key) ? [] : [[key, texts[index]] as const]));
    if (missing.size) {
      const vectors = await this.embeddings.embedPassages([...missing.values()]);
      validateEmbeddingBatch(vectors, missing.size, this.embeddings.dimensions());
      const rows = [...missing.keys()].map((key, index) => ({ cache_key: key, embedding: vectors[index] }));
      for (const row of rows) cached.set(row.cache_key, row.embedding);
      if (cacheAvailable) {
        // A derived-cache write failure must not discard a valid semantic ranking.
        await this.store.putCachedEmbeddings(rows).catch(() => {});
      }
    }
    const vectors = keys.map(key => cached.get(key)!);
    this.embeddings.rememberPassages?.(texts, vectors);
    return vectors;
  }

  async rerankCandidates<T extends {
    title: string;
    description?: string;
    content?: string;
    fresh_web?: boolean;
    score?: number;
    _rrf_score?: number;
  }>(
    query: string,
    rows: T[],
    limit: number,
    preparedQueryVector?: number[],
    signal?: AbortSignal,
  ): Promise<T[]> {
    ensureNotAborted(signal);
    const cappedLimit = Math.min(Math.max(limit, 1), 20);
    const visible = (selected: T[]): T[] => selected.map((entry) => {
      const { _rrf_score: _score, ...row } = entry;
      return row as T;
    });
    if (!this.embeddings.enabled() || rows.length < 2) return visible(rows.slice(0, cappedLimit));
    try {
      embeddingIndexKey(this.embeddings);
      const working = rows.slice(0, Math.max(cappedLimit, 12));
      let freshCount = working.filter((candidate) => candidate.fresh_web).length;
      for (const row of rows) {
        if (freshCount >= 2) break;
        if (!row.fresh_web || working.includes(row)) continue;
        working.push(row);
        freshCount++;
      }
      const [queryVector, passageVectors] = await Promise.all([
        preparedQueryVector
          ? Promise.resolve(preparedQueryVector)
          : this.embeddings.embedQuery(query),
        this.embedRerankPassages(working.map((row) => (
          `${row.title}\n${row.description ?? ''}\n${row.content?.slice(0, 1_200) ?? ''}`
        ))),
      ]);
      ensureNotAborted(signal);
      const semantic = working.map((row, index) => ({
        row,
        index,
        similarity: cosineSimilarity(queryVector, passageVectors[index]),
      })).sort((a, b) => b.similarity - a.similarity || a.index - b.index);
      const byIndex = new Map(semantic.map((entry) => [entry.index, entry]));
      const selected = working.slice(0, cappedLimit).map((_row, index) => byIndex.get(index)!);
      const tail = semantic.filter((entry) => entry.index >= cappedLimit && !entry.row.fresh_web);
      for (const candidate of tail.slice(0, 2)) {
        let replacement = -1;
        for (let index = 2; index < selected.length; index++) {
          if (selected[index].row.fresh_web) continue;
          if (replacement < 0 || selected[index].similarity < selected[replacement].similarity) {
            replacement = index;
          }
        }
        if (replacement < 0 || candidate.similarity - selected[replacement].similarity < 0.05) continue;
        selected[replacement] = candidate;
      }
      const fresh = semantic.filter((entry) => entry.row.fresh_web);
      const freshFloor = Math.min(fresh.length, cappedLimit >= 10 ? 2 : 1);
      const selectedFresh = selected.filter((entry) => entry.row.fresh_web).length;
      for (let index = selectedFresh; index < freshFloor; index++) {
        const candidate = fresh.find((entry) => !selected.some((selectedEntry) => (
          selectedEntry.row === entry.row
        )));
        const replace = [...selected].reverse().findIndex((entry, reverseIndex) => (
          selected.length - 1 - reverseIndex >= 2 && !entry.row.fresh_web
        ));
        if (!candidate || replace < 0) break;
        selected.splice(selected.length - 1 - replace, 1, candidate);
      }
      return visible(selected.map((entry) => entry.row));
    } catch (error) {
      if (signal?.aborted) throw error;
      return visible(rows.slice(0, cappedLimit));
    }
  }
}
