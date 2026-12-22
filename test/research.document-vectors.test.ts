import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ResearchService } from '../src/research/service.js';

afterEach(() => { delete process.env.SURF_EXP_VECTOR_DOCUMENTS_ONLY; });
const unit = (angle: number) => Array.from({ length: 384 }, (_, i) => i === 0 ? Math.cos(angle) : i === 1 ? Math.sin(angle) : 0);

it('compares every document vector, leaves code out and follows index changes', async () => {
  process.env.SURF_EXP_VECTOR_DOCUMENTS_ONLY = '1';
  const root = await mkdtemp(join(tmpdir(), 'surf-docvec-'));
  const service = new ResearchService({ enabled: true, root, endpoint: 'mem://', vectorModel: '' });
  try {
    await service.createProject('P', 'p');
    const store = service.maintenanceStore();
    const make = (family: 'document' | 'code', n: number, generation: string) => ({ item_id: `${family}:${n}`, project_id: 'p', source_family: family, source_id: `${family}${n}`,
      title: `T${n}`, url: `https://example.com/${family}/${n}`, content_hash: `h${n}-${generation}`, exact_terms: [], text: `text ${n}` });
    const publish = async (family: 'document' | 'code', angles: number[], generation: string) => {
      const items = angles.map((_, n) => make(family, n, generation));
      await store.commitRetrievalGeneration('p', family, generation, await store.planRetrievalItemDelta('p', family, items),
        items.map((item, n) => ({ item, embedding: unit(angles[n]) })), 'model');
    };
    // More rows than the shortcut limit, with the best document last and every code row closer than it.
    await publish('code', Array.from({ length: 30 }, () => 0), 'c1');
    await publish('document', [...Array.from({ length: 1_100 }, (_, n) => 0.5 + n / 2_000), 0.1], 'd1');
    const hits: Array<{ source_id: string }>[] = [];
    (store as unknown as { hydrateRetrieval(rows: Array<{ source_id: string }>): Promise<unknown[]> }).hydrateRetrieval = async rows => { hits.push(rows); return []; };
    await store.searchProjectVector('p', 'model', unit(0), 3);
    expect(hits.at(-1)!.map(row => row.source_id)).toEqual(['document1100', 'document0', 'document1']);
    await publish('document', [0.9, 0.2], 'd2');
    await store.searchProjectVector('p', 'model', unit(0), 3);
    expect(hits.at(-1)!.map(row => row.source_id)).toEqual(['document1', 'document0']);
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});
