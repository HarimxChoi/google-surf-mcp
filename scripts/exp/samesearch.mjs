// Same answers from two builds? usage: node samesearch.mjs <build> <store copy> <fast|full> <out.json> [questions]
import { readFileSync, writeFileSync } from 'node:fs'; import { join, resolve } from 'node:path'; import { pathToFileURL } from 'node:url';
const [build, root, mode, out, max = '60'] = process.argv.slice(2), load = p => import(pathToFileURL(resolve(build, p)).href); setInterval(() => {}, 1000);
const { ResearchService } = await load('research/service.js'), { DEFAULT_RESEARCH_VECTOR_MODEL } = await load('research/dense.js');
const T = './test-data', V = process.env.VARIANTS ?? join(T, 'all-variants.jsonl'), Q = process.env.QUESTIONS ?? join(T, 'all-questions.tsv'), variants = new Map(readFileSync(V, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(r => [r.qid, r.variants]));
const qs = readFileSync(Q, 'utf8').split('\n').filter(Boolean).map(l => l.trim().split('\t')).slice(0, +max);
const s = new ResearchService({ enabled: true, root, vectorThreads: 4, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL, fastSearch: mode === 'fast', queryTimeoutMs: 120_000 });
const ps = (await s.listProjects()).filter(p => p.status !== 'forgotten').map(p => p.project_id), res = {}, t0 = Date.now();
const clean = r => JSON.parse(JSON.stringify(r, (k, v) => ['timings', 'request_id', 'updated_at', 'started_at'].includes(k) ? undefined : typeof v === 'number' && !Number.isInteger(v) ? +v.toPrecision(10) : v));
const run = async (name, f) => { const t = Date.now(); try { res[name] = clean(await f()); } catch (e) { res[name] = { error: e.message.slice(0, 200) }; } if (Date.now() - t > 20000) console.log('slow', name, Date.now() - t); };
const main = ps.includes('project-a') ? 'project-a' : ps[0], others = ps.filter(p => p !== main).slice(0, 5);
await s.waitForIdle();
for (const [i, [id, , q]] of qs.entries()) {
  const v = variants.get(id) ?? [], p = i % 3 === 2 ? ps[i % ps.length] : main;
  await run(`${id} plain`, () => s.searchBatch(p, q, [], 10));
  await run(`${id} variants`, () => s.searchBatch(p, q, v, 10, [], undefined, undefined, true, true));
  if (i % 4 === 0) await run(`${id} several`, () => s.searchBatch(main, q, v, 10, others));
  if (i % 5 === 0) for (const lane of ['exact', 'bm25', 'vector', 'graph']) await run(`${id} ${lane}`, () => s.searchBatch(p, q, v.slice(0, 1), 5, [], undefined, { retrieval_lanes: [lane] }));
  if (i % 6 === 0) { await run(`${id} families`, () => s.searchFamilies(p, q, 5)); await run(`${id} stored`, () => s.searchStored(p, q, v, 5, others.slice(0, 1))); await run(`${id} code`, () => s.searchBatch(p, q, v, 5, [], undefined, { source_families: ['code'] })); }
  if (i % 10 === 0) { await run(`${id} context`, () => s.searchBatch(p, q, [], 5, [], undefined, { assertion_context: { method: 'measured' } })); await run(`${id} grouped`, () => s.searchGrouped(p, [{ id: 'a', query: q }, { id: 'b', query: v[0] ?? q }], others.slice(0, 2))); }
}
if (mode === 'full') for (const p of ps.slice(0, 4)) await run(`graph ${p}`, async () => { const g = await s.materializeGraph([p]); return { id: g.projection.projection_id, hash: g.projection.source_hash, nodes: g.projection.nodes.length, edges: g.projection.edges.length }; });
writeFileSync(out, JSON.stringify(res)); console.log(mode, Object.keys(res).length, 'cases', Object.values(res).filter(r => r.error).length, 'errors', Object.values(res).filter(r => (r.results ?? []).length).length, 'with results', Math.round((Date.now() - t0) / 1000), 's', ps.length, 'projects'); console.log([...new Set(Object.values(res).map(r => r.error).filter(Boolean))].slice(0, 4)); await s.close(); process.exit(0);
