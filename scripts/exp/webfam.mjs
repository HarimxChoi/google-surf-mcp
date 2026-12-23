// Test copies only: the stored-knowledge part of a live web search. usage: node webfam.mjs <root> <queries.jsonl> <n> <one|six>
import { readFileSync } from 'node:fs'; import { ResearchService } from '../../build/research/service.js'; import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js'; import { fuseLocalFamilies } from '../../build/research/integration.js';
const [root, file, n, scope] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no'); setInterval(() => {}, 1000);
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, vectorThreads: 4, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL }); s.recoveredDirtyProjects = true; await s.listProjects();
const all = ['project-a', 'project-b', 'project-c', 'project-d', 'project-e', 'inbox'];
const rows = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)), step = Math.floor(rows.length / n), out = [];
for (const q of rows.filter((_, i) => i % step === 0).slice(0, n)) { const t = performance.now(); let hits = [], note = '';
  try { const f = await s.searchStored(q.project_id, q.query, process.env.VAR === '1' ? q.variants ?? [] : [], 10, scope === 'six' ? all.filter(p => p !== q.project_id) : []); note = f.degraded_lanes.join(','); hits = await s.rerankCandidates(q.query, fuseLocalFamilies(f, 10), 10); } catch (e) { note = String(e).slice(0, 100); }
  const gold = new Set(q.gold), rank = hits.findIndex(h => [h.document_id, h.record_id, h.revision_id, h.url].some(k => gold.has(k))) + 1; out.push({ rank, ms: Math.round(performance.now() - t) }); if (+n <= 8) console.log(q.qid, 'rank', rank, out.at(-1).ms, 'ms', note, Math.round(process.memoryUsage.rss() / 2 ** 20), 'MB'); }
const ms = out.map(o => o.ms).sort((a, b) => a - b); console.log(`${scope} top10 ${out.filter(o => o.rank).length}/${out.length} median ${ms[ms.length >> 1]} ms max ${ms.at(-1)}`); process.exit(0);
