// Is the answer of a web search without a project the same in two builds? Fixed live results, real embedding model, empty temporary store.
import { readFileSync, mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join, resolve } from 'node:path'; import { pathToFileURL } from 'node:url'; import { createHash } from 'node:crypto';
const [build, hits] = process.argv.slice(2), load = p => import(pathToFileURL(resolve(build, p)).href); setInterval(() => {}, 1000);
const { ResearchService } = await load('research/service.js'), { DEFAULT_RESEARCH_VECTOR_MODEL } = await load('research/dense.js'), o = await load('research/orchestrator.js'), { formatToolResponse } = await load('response.js');
const s = new ResearchService({ enabled: true, root: mkdtempSync(join(tmpdir(), 'surf-same-')), vectorThreads: 4, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL });
const rows = readFileSync(hits, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.hits.length >= 5).slice(0, 12), out = [];
const live = r => r.hits.map((h, i) => ({ title: h.t, url: `https://example.com/${r.qid}/${i}`, description: `${h.t} result ${i}` }));
for (const limit of [5, 10]) for (const r of rows) { const a = await o.runSearchWithResearch({ query: r.hits[0].t.slice(0, 200), limit, retrieval_mode: 'hybrid' }, s, async () => formatToolResponse({ results: live(r) })); out.push(a.structuredContent.results.map(x => x.url)); }
const queries = rows.slice(0, 4).map(r => r.qid + ' ' + r.hits[0].t.slice(0, 100)), p = await o.runParallelWithResearch({ queries, limit: 5, retrieval_mode: 'hybrid' }, s, async () => formatToolResponse({ results: queries.map((query, i) => ({ query, results: live(rows[i]) })) })); out.push(p.structuredContent.results.map(g => g.results.map(x => x.url)));
console.log(out.length, 'answers', createHash('sha256').update(JSON.stringify(out)).digest('hex').slice(0, 16)); process.exit(0);
