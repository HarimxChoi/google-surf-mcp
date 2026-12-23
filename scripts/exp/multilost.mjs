// Test copies only: for questions lost in a several-project search, do the top hits hold the same text as the right answer?
import { readFileSync } from 'node:fs'; import { ResearchService } from '../../build/research/service.js'; import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, ids, ...files] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no'); setInterval(() => {}, 1000);
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, vectorThreads: 4, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL }); s.recoveredDirtyProjects = true; await s.listProjects();
const all = ['project-a', 'project-b', 'project-c', 'project-d', 'project-e', 'inbox'];
const want = new Set(ids.split(',')), rows = files.flatMap(f => readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))).filter(q => want.has(q.qid));
const norm = t => (t ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
for (const q of rows) { const gold = new Set(q.gold), is = h => [h.document_id, h.record_id, h.revision_id, h.url].some(k => gold.has(k));
  const one = (await s.searchBatch(q.project_id, q.query, q.variants ?? [], 10)).results.find(is), many = (await s.searchBatch(q.project_id, q.query, q.variants ?? [], 20, all.filter(p => p !== q.project_id))).results;
  const twin = many.slice(0, 10).findIndex(h => one && (norm(h.content ?? h.description) === norm(one.content ?? one.description) || h.title === one.title)) + 1;
  console.log(q.qid, 'gold rank of 20:', many.findIndex(is) + 1, 'same text or title in top 10:', twin, 'from own project:', many.slice(0, 10).filter(h => h.project_ids.includes(q.project_id)).length); }
process.exit(0);
