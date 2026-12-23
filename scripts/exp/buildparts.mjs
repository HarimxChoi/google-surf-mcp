// Time of each index build and disk write in the first search of every project. usage: buildparts.mjs <root> <queries.jsonl>
import { readFileSync } from 'node:fs'; import { ResearchService } from '../../build/research/service.js'; import { SearchCache } from '../../build/research/searchCache.js'; import { WordIndex } from '../../build/research/anyWords.js'; import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, queries] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const get = SearchCache.prototype.get, write = SearchCache.prototype.write, read = SearchCache.prototype.read; let log = [];
SearchCache.prototype.get = function (key, refresh) { return get.call(this, key, async held => { const t = performance.now(), r = await refresh(held); const ms = performance.now() - t; if (ms > 50) log.push(`${this.options.kind} build ${Math.round(ms)}`); return r; }); };
SearchCache.prototype.write = async function (...a) { const t = performance.now(); await write.apply(this, a); log.push(`${this.options.kind} write ${Math.round(performance.now() - t)}`); };
SearchCache.prototype.read = async function (...a) { const t = performance.now(), r = await read.apply(this, a); log.push(`${this.options.kind} read ${Math.round(performance.now() - t)}${r ? '' : ' none'}`); return r; };
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, vectorThreads: 4, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL, fastSearch: true }); s.recoveredDirtyProjects = true; await s.listProjects();
let t = performance.now(); await s.embeddings.embedQuery('warm'); console.log('model load', Math.round(performance.now() - t));
const seen = new Set(); for (const c of readFileSync(queries, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))) { if (seen.has(c.project_id)) continue; seen.add(c.project_id); log = []; t = performance.now(); await s.searchBatch(c.project_id, c.query, c.variants ?? [], 10); console.log(c.project_id.slice(0, 26), Math.round(performance.now() - t), '|', log.join(', ')); }
await s.close(); process.exit(0);
