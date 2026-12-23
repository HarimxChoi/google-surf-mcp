// For each record question: is the answer stored, indexed, embedded, in the graph text, and where does its vector rank? usage: recordmiss.mjs <root> <rows.jsonl>
import { readFileSync } from 'node:fs'; import { ResearchService } from '../../build/research/service.js'; import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, rowsPath] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const lines = path => readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
const ranks = new Map(lines(rowsPath).map(row => [row.qid, row.ranks.fused])), cases = lines('./test-data/q2.jsonl').filter(row => row.stratum === 'record');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL }); s.recoveredDirtyProjects = true; const db = await s.maintenanceStore().open();
const cache = new Map();
const load = async project => { if (!cache.has(project)) {
  const [docs] = await db.query('SELECT document_id, state FROM project_document WHERE project_id = $project', { project }).collect();
  const [vectors] = await db.query("SELECT source_id, embedding FROM retrieval_vector WHERE project_id = $project AND source_family = 'document'", { project }).collect();
  const [items] = await db.query("SELECT VALUE source_id FROM retrieval_item WHERE project_id = $project AND source_family = 'document'", { project }).collect();
  const [graph] = await db.query('SELECT VALUE node_id FROM graph_search_node WHERE project_id = $project', { project }).collect();
  cache.set(project, { docs: new Map(docs.map(d => [d.document_id, d.state])), items: new Set(items), vectors, graph }); console.error(project, docs.length, 'docs', vectors.length, 'vectors', graph.length, 'graph'); } return cache.get(project); };
for (const item of cases) { const have = await load(item.project_id), doc = item.gold.find(g => g.startsWith('catalog-')), revision = item.gold[1];
  const [q] = await s.embeddings.embedQueries([item.query]); const best = new Map();
  for (const row of have.vectors) { let dot = 0; for (let i = 0; i < 384; i++) dot += q[i] * row.embedding[i]; if (dot > (best.get(row.source_id) ?? -2)) best.set(row.source_id, dot); }
  const mine = best.get(doc);
  console.log(JSON.stringify({ qid: item.qid, project: item.project_id.slice(0, 16), lang: item.lang, rank: ranks.get(item.qid), doc: have.docs.get(doc) ?? 'absent', indexed: have.items.has(doc), graph: have.graph.some(id => id.includes(item.gold[0]) || id.includes(revision)), vector_rank: mine === undefined ? null : 1 + [...best.values()].filter(v => v > mine).length, of: best.size })); }
process.exit(0);
