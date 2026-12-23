#!/usr/bin/env node
// Test copies only: times each lane alone and in sequence for one query, plus the source search steps.
import { ResearchService } from '../../src/research/service.js';
import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../src/research/dense.js';
const [root, projectId, query] = process.argv.slice(2);
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const service = new ResearchService({ enabled: true, root, vectorThreads: 2, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL });
await service.listProjects();
const s = service as unknown as { store: Record<string, (...a: unknown[]) => Promise<unknown>>; embeddings: { embedQuery(t: string): Promise<number[]>; modelId(): string } };
const store = s.store;
for (const name of ['readSourceBodies', 'documentSourceMaps', 'searchSourceRanks', 'hydrateRetrieval']) {
  const fn = store[name];
  store[name] = async function (this: unknown, ...a: unknown[]) { const t = Date.now(); try { return await fn.apply(this, a); } finally { console.log(`   ${name} ${Date.now() - t}ms`); } };
}
const time = async (label: string, f: () => Promise<unknown>) => { const t = Date.now(); const r = await f(); console.log(`${label} ${Date.now() - t}ms rows=${Array.isArray(r) ? r.length : '?'}`); };
const emb = await s.embeddings.embedQuery(query);
for (let round = 0; round < 2; round++) {
  console.log(`-- round ${round}`);
  await time('exact', () => store.searchProjectExact(projectId, query, 20));
  await time('bm25', () => store.searchProjectBm25(projectId, query, 20));
  await time('vector', () => store.searchProjectVector(projectId, s.embeddings.modelId(), emb, 20));
}
await service.close();
process.exit(0);
