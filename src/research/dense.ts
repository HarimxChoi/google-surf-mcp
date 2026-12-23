import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { embeddingBatchSize } from './resources.js';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RESEARCH_VECTOR_MODEL = 'Xenova/multilingual-e5-small';
export const DEFAULT_RESEARCH_VECTOR_REVISION = '761b726dd34fb83930e26aab4e9ac3899aa1fa78';
export const RESEARCH_VECTOR_DIMENSIONS = 384;

type FeatureExtractor = ((
  texts: string[],
  options: { pooling: 'mean'; normalize: true; truncation: true },
) => Promise<{ tolist(): number[][] }>) & { dispose?: () => Promise<void> };

export interface EmbeddingDiagnostics {
  loaded: boolean;
  cached_vectors: number;
  inference_active: boolean;
  completed_batches: number;
}

export interface EmbeddingProvider {
  enabled(): boolean;
  modelId(): string | undefined;
  dimensions(): number;
  fingerprint?(): { revision?: string; normalization: string; quantization: string; runtime?: string };
  embedQuery(text: string): Promise<number[]>;
  embedQueries?(texts: string[]): Promise<number[][]>;
  embedPassages(texts: string[]): Promise<number[][]>;
  prepare?(): Promise<void>;
  cachedPassages?(texts: string[]): Map<number, number[]>;
  rememberPassages?(texts: string[], vectors: number[][]): void;
  diagnostics?(): EmbeddingDiagnostics;
  dispose?(): Promise<void>;
}

export function embeddingContract(provider: EmbeddingProvider) {
  const descriptor = { model: provider.modelId() ?? 'disabled', dimensions: provider.dimensions(),
    ...(provider.fingerprint?.() ?? { normalization: 'provider_defined', quantization: 'provider_defined' }) };
  return { ...descriptor, fingerprint: createHash('sha256').update(JSON.stringify(descriptor)).digest('hex'),
    compatible: !provider.enabled() || descriptor.dimensions === RESEARCH_VECTOR_DIMENSIONS,
    rebuild_action: 'Rebuild derived indexes after a provider or fingerprint change; source records are preserved.' };
}

export function embeddingIndexKey(provider: EmbeddingProvider): string | undefined {
  if (!provider.enabled()) return undefined;
  const contract = embeddingContract(provider);
  if (!contract.compatible) throw new Error(`embedding configuration mismatch: provider dimension ${contract.dimensions}, index dimension ${RESEARCH_VECTOR_DIMENSIONS}; use a compatible provider before rebuilding derived indexes`);
  return `${contract.model}#${contract.fingerprint}`;
}

export function validateEmbeddingBatch(vectors: number[][], count: number, dimensions = RESEARCH_VECTOR_DIMENSIONS): void {
  if (vectors.length !== count || vectors.some(v => v.length !== dimensions || v.some(x => !Number.isFinite(x)))) {
    throw new Error(`embedding output mismatch: expected ${count} finite vectors of ${dimensions} dimensions`);
  }
}

export interface EmbeddingRuntimeOptions {
  lowMemory?: boolean;
  threads?: number;
  batchSize?: number;
}

export function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length !== right.length || !left.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index++) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : 0;
}

export class LocalEmbeddingModel implements EmbeddingProvider {
  private extractor?: Promise<FeatureExtractor>;
  private readonly cache = new Map<string, number[]>();
  private readonly revision?: string;
  private inferenceTail: Promise<unknown> = Promise.resolve();
  private loaded = false;
  private inferenceActive = false;
  private completedBatches = 0;

  constructor(
    private readonly model?: string,
    private readonly extractorFactory?: () => Promise<FeatureExtractor>,
    revision?: string,
    private readonly runtimeOptions: EmbeddingRuntimeOptions = {},
  ) {
    this.revision = revision
      ?? (model === DEFAULT_RESEARCH_VECTOR_MODEL ? DEFAULT_RESEARCH_VECTOR_REVISION : undefined);
  }

  enabled(): boolean {
    return Boolean(this.model);
  }

  modelId(): string | undefined {
    return this.model && this.revision ? `${this.model}@${this.revision}` : this.model;
  }

  dimensions(): number {
    return RESEARCH_VECTOR_DIMENSIONS;
  }

  fingerprint() {
    return { revision: this.revision ?? 'unspecified', normalization: 'l2-mean-e5-prefix-v1', quantization: 'q8',
      runtime: 'transformers-4.2.0-pinned-tokenizer-v1' };
  }

  diagnostics(): EmbeddingDiagnostics {
    return {
      loaded: this.loaded,
      cached_vectors: this.cache.size,
      inference_active: this.inferenceActive,
      completed_batches: this.completedBatches,
    };
  }

  private async load(): Promise<FeatureExtractor> {
    if (!this.model) throw new Error('vector search disabled');
    const runtimeUrl = [
      new URL('../../vendor/transformers.node.min.mjs', import.meta.url),
      new URL('../../../vendor/transformers.node.min.mjs', import.meta.url),
    ].find((candidate) => existsSync(fileURLToPath(candidate)));
    if (!runtimeUrl) throw new Error('vendored Transformers.js runtime missing');
    const configuredThreads = this.runtimeOptions.threads
      ?? Number(process.env.SURF_RESEARCH_VECTOR_THREADS);
    const threads = Number.isFinite(configuredThreads) && configuredThreads > 0
      ? Math.min(16, Math.floor(configuredThreads))
      : Math.min(4, availableParallelism());
    const lowMemory = this.runtimeOptions.lowMemory
      ?? process.env.SURF_RESEARCH_VECTOR_LOW_MEMORY !== 'false';
    this.extractor ??= this.extractorFactory?.() ?? import(runtimeUrl.href)
      .then(async ({ pipeline }) => await pipeline(
        'feature-extraction',
        this.model!,
        {
          dtype: 'q8',
          ...(this.revision ? { revision: this.revision } : {}),
          session_options: {
            executionMode: 'sequential',
            intraOpNumThreads: threads,
            interOpNumThreads: 1,
            enableCpuMemArena: !lowMemory,
            enableMemPattern: !lowMemory,
            graphOptimizationLevel: 'all',
          },
        },
      ) as unknown as FeatureExtractor);
    const extractor = await this.extractor;
    this.loaded = true;
    return extractor;
  }

  // A model that cannot be loaded is reported by the first text it should encode.
  async prepare(): Promise<void> { await this.load().catch(() => {}); }

  private key(text: string): string {
    return createHash('sha256').update(`${this.model}\0${this.revision ?? ''}\0${text}`).digest('hex');
  }

  private prefix(kind: 'query' | 'passage', text: string): string {
    return this.model?.toLowerCase().includes('e5') ? `${kind}: ${text}` : text;
  }

  private async embed(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const output = new Array<number[]>(texts.length);
    const missingByKey = new Map<string, { indexes: number[]; text: string; key: string }>();
    texts.forEach((text, index) => {
      const key = this.key(text);
      const cached = this.cache.get(key);
      if (cached) output[index] = cached;
      else {
        const pending = missingByKey.get(key);
        if (pending) pending.indexes.push(index);
        else missingByKey.set(key, { indexes: [index], text, key });
      }
    });
    const missing = [...missingByKey.values()];
    if (missing.length) {
      const batchSize = embeddingBatchSize(this.runtimeOptions.batchSize);
      for (let index = 0; index < missing.length; index += batchSize) {
        const batch = missing.slice(index, index + batchSize);
        const work = this.inferenceTail.then(async () => {
          const uncached = batch.filter((row) => !this.cache.has(row.key));
          if (uncached.length) {
            const extractor = await this.load();
            this.inferenceActive = true;
            let vectors: number[][];
            try {
              vectors = (await extractor(
                uncached.map((row) => row.text.slice(0, 4_000)),
                { pooling: 'mean', normalize: true, truncation: true },
              )).tolist();
              this.completedBatches++;
            } finally {
              this.inferenceActive = false;
            }
            if (vectors.length !== uncached.length
              || vectors.some((vector) => vector.length !== RESEARCH_VECTOR_DIMENSIONS)) {
              throw new Error(`vector model must return ${RESEARCH_VECTOR_DIMENSIONS} dimensions`);
            }
            uncached.forEach((row, batchIndex) => this.cache.set(row.key, vectors[batchIndex]));
          }
          batch.forEach((row) => {
            const vector = this.cache.get(row.key)!;
            row.indexes.forEach((index) => { output[index] = vector; });
          });
          while (this.cache.size > 512) this.cache.delete(this.cache.keys().next().value!);
        });
        this.inferenceTail = work.catch(() => {});
        await work;
      }
    }
    return output;
  }

  async embedQuery(text: string): Promise<number[]> {
    return (await this.embed([this.prefix('query', text)]))[0];
  }

  async embedQueries(texts: string[]): Promise<number[][]> {
    return await this.embed(texts.map((text) => this.prefix('query', text)));
  }

  async embedPassages(texts: string[]): Promise<number[][]> {
    return await this.embed(texts.map((text) => this.prefix('passage', text)));
  }

  cachedPassages(texts: string[]): Map<number, number[]> {
    const cached = new Map<number, number[]>();
    texts.forEach((text, index) => {
      const vector = this.cache.get(this.key(this.prefix('passage', text)));
      if (vector) cached.set(index, vector);
    });
    return cached;
  }

  rememberPassages(texts: string[], vectors: number[][]): void {
    validateEmbeddingBatch(vectors, texts.length, this.dimensions());
    texts.forEach((text, index) => this.cache.set(this.key(this.prefix('passage', text)), vectors[index]));
    while (this.cache.size > 512) this.cache.delete(this.cache.keys().next().value!);
  }

  async dispose(): Promise<void> {
    await this.inferenceTail;
    const pending = this.extractor;
    this.extractor = undefined;
    this.cache.clear();
    if (pending) await (await pending).dispose?.();
    this.loaded = false;
  }
}
