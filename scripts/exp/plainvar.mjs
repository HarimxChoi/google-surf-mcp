// Test copies only: rank of the right answer with the question alone and with its variants. usage: plainvar.mjs <root> <out.json> <file>...
import { readFileSync, writeFileSync } from 'node:fs'; import { pathToFileURL } from 'node:url'; const B = pathToFileURL(process.env.BUILD ?? 'build').href; const { ResearchService } = await import(B + '/research/service.js'), { DEFAULT_RESEARCH_VECTOR_MODEL } = await import(B + '/research/dense.js');
const [root, outFile, ...files] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, vectorThreads: 4, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL }); s.recoveredDirtyProjects = true; await s.listProjects(); const all = [];
for (const file of files) { const rows = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)); const got = { plain: [], var: [] };
  for (const q of rows) { const gold = new Set(q.gold), row = { qid: q.qid, query: q.query, lang: q.lang, project_id: q.project_id, stratum: q.stratum };
    for (const mode of ['plain', 'var']) { const t = performance.now(); const { results } = await s.searchBatch(q.project_id, q.query, mode === 'var' ? q.variants ?? [] : [], 20);
      const rank = results.findIndex(h => [h.document_id, h.record_id, h.revision_id, h.url].some(k => gold.has(k))) + 1; row[mode] = rank; got[mode].push({ rank, ms: performance.now() - t }); } all.push(row); }
  for (const mode of ['plain', 'var']) { const g = got[mode], ms = g.map(x => x.ms).sort((a, b) => a - b); const top = n => g.filter(x => x.rank && x.rank <= n).length; console.log(file.split('/').at(-1), mode, `n ${g.length} top1 ${top(1)} top5 ${top(5)} top10 ${top(10)} top20 ${top(20)} median ${Math.round(ms[ms.length >> 1])} ms`); } }
writeFileSync(outFile, JSON.stringify(all)); await s.close(); process.exit(0);
