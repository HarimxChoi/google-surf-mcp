#!/usr/bin/env node
// Test copies only: recomputes a sample of vectors stored under the old key and compares them with the stored values.
import { ResearchService } from '../../src/research/service.js';
import { cosineSimilarity, DEFAULT_RESEARCH_VECTOR_MODEL, embeddingIndexKey, type EmbeddingProvider } from '../../src/research/dense.js';
const [root, perGroup = '60'] = process.argv.slice(2);
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
type Row = Record<string, any>;
const service = new ResearchService({ enabled: true, root, vectorThreads: 8, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL });
await service.listProjects();
const s = service as unknown as { store: { open(): Promise<{ query(t: string, v?: Row): { collect(): Promise<any[]> } }> }; embeddings: EmbeddingProvider };
const db = await s.store.open(), key = embeddingIndexKey(s.embeddings)!, old = key.split('#')[0];
const q = async (t: string, v: Row = {}) => (await db.query(t, v).collect())[0] as Row[];
const groups = await q('SELECT project_id, source_family, embedding_model, count() AS n FROM retrieval_vector GROUP BY project_id, source_family, embedding_model');
console.log(JSON.stringify(groups.map(g => [g.project_id.slice(0, 22), g.source_family, g.embedding_model === key ? 'current' : g.embedding_model === old ? 'old' : 'other', g.n])));
for (const g of groups.filter(g => g.embedding_model === old || g.embedding_model === key)) {
  const ids = await q('SELECT VALUE item_id FROM retrieval_vector WHERE project_id = $p AND embedding_model = $m AND source_family = $f', { p: g.project_id, m: g.embedding_model, f: g.source_family }) as unknown as string[];
  const step = Math.max(1, Math.floor(ids.length / Number(perGroup)));
  const picked = ids.sort().filter((_, i) => i % step === 0).slice(0, Number(perGroup));
  const rows = await q('SELECT item_id, source_id, content_hash, span_start, span_end, embedding FROM retrieval_vector WHERE project_id = $p AND item_id IN $ids', { p: g.project_id, ids: picked });
  const texts: string[] = [], stored: number[][] = []; let missing = 0;
  for (const r of rows) {
    let text: string | undefined;
    if (g.source_family === 'code') {
      const [b] = await q('SELECT text FROM type::record("source_body", $h)', { h: r.content_hash });
      text = b?.text?.slice(r.span_start, r.span_end);
    } else {
      const [b] = await q('SELECT text FROM chunk WHERE document_id = $d AND chunk_index = $i AND chunk_set_id = (SELECT VALUE active_chunk_set_id FROM project_document WHERE project_id = $p AND document_id = $d)[0] LIMIT 1', { d: r.source_id, i: Number(r.item_id.split(':').at(-1)), p: g.project_id });
      text = b?.text;
    }
    if (text) { texts.push(text); stored.push(r.embedding); } else missing++;
  }
  const fresh: number[][] = [];
  for (let i = 0; i < texts.length; i += 16) fresh.push(...await s.embeddings.embedPassages(texts.slice(i, i + 16)));
  const alone: number[][] = [];
  const fresh2 = new ((await import('../../src/research/dense.js')).LocalEmbeddingModel)(DEFAULT_RESEARCH_VECTOR_MODEL, undefined, undefined, { threads: 8 } as never);
  for (const t of texts.slice(0, 30)) alone.push(...await fresh2.embedPassages([t]));
  const show = (l: string, v: number[]) => { v.sort((a, b) => a - b); console.log('  ', l, 'n', v.length, 'min', v[0]?.toFixed(4), 'median', v[Math.floor(v.length / 2)]?.toFixed(4)); };
  show('batched vs alone', alone.map((v, i) => cosineSimilarity(v, fresh[i])));
  show('stored vs alone', alone.map((v, i) => cosineSimilarity(v, stored[i])));
  const cos = fresh.map((v, i) => cosineSimilarity(v, stored[i])).sort((a, b) => a - b);
  console.log(g.embedding_model === key ? 'CURRENT' : 'OLD', g.project_id.slice(0, 22), g.source_family, 'n', cos.length, 'missing', missing, 'min', cos[0]?.toFixed(4), 'p5', cos[Math.floor(cos.length * .05)]?.toFixed(4), 'median', cos[Math.floor(cos.length / 2)]?.toFixed(4));
}
await service.close(); process.exit(0);
