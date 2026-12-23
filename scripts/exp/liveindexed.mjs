// Read-only: how many records named by the cancelled jobs are already searchable in the live store.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ResearchService } from '../../build/research/service.js';
const jobs = JSON.parse(readFileSync('./notes/live-unfinished-jobs-20261222.json', 'utf8'));
const service = new ResearchService({ enabled: true, root: process.env.SURF_RESEARCH_ROOT, openTimeoutMs: 400000 });
const db = await service.store.open();
console.log('unfinished', (await service.store.listPendingKnowledgeJobs()).length, 'dirty projects', (await service.store.listDirtyProjects()).length);
const want = new Map();
for (const job of jobs) { const catalog = job.schema_version === 'catalog-record-v1'; if (!catalog && job.schema_version !== 'capture-index-v1') continue;
  for (const id of job.affected_source_ids) { const doc = catalog ? `catalog-${createHash('sha256').update(id).digest('hex').slice(0, 32)}` : id; const key = `${job.project_id} | ${job.schema_version}`; if (!want.has(key)) want.set(key, new Set()); want.get(key).add(doc); } }
const cache = new Map();
const idsOf = async project => { if (!cache.has(project)) { const t = Date.now();
  const [docs] = await db.query("SELECT document_id, state FROM project_document WHERE project_id = $project", { project }).collect();
  const [items] = await db.query("SELECT source_id, embedding_model FROM retrieval_item WHERE project_id = $project AND source_family = 'document'", { project }).collect();
  cache.set(project, { text: new Set(docs.filter(d => d.state === 'lexical_active').map(d => d.document_id)), items: new Set(items.map(d => d.source_id)), vectors: new Set(items.filter(d => d.embedding_model).map(d => d.source_id)) }); console.error(project, Date.now() - t, 'ms'); } return cache.get(project); };
for (const [key, docs] of want) { const have = await idsOf(key.split(' | ')[0]), ids = [...docs], n = set => ids.filter(id => set.has(id)).length;
  console.log(key, '| records', ids.length, '| keyword text', n(have.text), '| in retrieval index', n(have.items), '| with vector', n(have.vectors)); }
await service.close(); process.exit(0);
