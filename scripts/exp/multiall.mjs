// Test copies only: searches over several projects. usage: SURF_RESEARCH_FAST_SEARCH=<true|false> node multi.mjs <root> <queries.jsonl> <n> <variants 0|1>
import { readFileSync } from 'node:fs'; import { ResearchService } from '../../build/research/service.js'; import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, file, n, variants] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no'); setInterval(() => {}, 1000);
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, vectorThreads: 4, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL }); s.recoveredDirtyProjects = true; await s.listProjects();
const all = (await s.listProjects()).filter(p => p.status !== 'forgotten' && p.project_id !== 'inbox').map(p => p.project_id);
const rows = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)), step = Math.floor(rows.length / n), out = [];
for (const q of rows.filter((_, i) => i % step === 0).slice(0, n)) { const t = performance.now(); let hits = [], error = '', degraded = '';
  try { const r = await s.searchBatch(q.project_id, q.query, +variants ? q.variants ?? [] : [], 10, all.filter(p => p !== q.project_id)); hits = r.results; degraded = r.degraded_lanes.join(','); } catch (e) { error = String(e).slice(0, 80); }
  const gold = new Set(q.gold), rank = hits.findIndex(h => [h.document_id, h.record_id, h.revision_id, h.url].some(k => gold.has(k))) + 1; out.push({ rank, ms: Math.round(performance.now() - t) }); console.log(degraded, q.qid, 'rank', rank, out.at(-1).ms, 'ms', degraded, error, Math.round(process.memoryUsage.rss() / 2 ** 20), 'MB'); }
console.log(all.length, 'projects'); const ms = out.map(o => o.ms).sort((a, b) => a - b); console.log(`top10 ${out.filter(o => o.rank).length}/${out.length} median ${ms[ms.length >> 1]} ms max ${ms.at(-1)}`); process.exit(0);
