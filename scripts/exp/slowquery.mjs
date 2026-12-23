// Logs every store query of one search that takes longer than a second. Test copies only.
// usage: node slowquery.mjs <store-root> <queries.jsonl> <seconds>
import { readFileSync } from 'node:fs';
import { Surreal } from 'surrealdb';
import { ResearchService } from '../../build/research/service.js';
import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, queries, seconds] = process.argv.slice(2);
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const running = new Map(); let n = 0;
const text = q => String(typeof q === 'string' ? q : q?.query ?? q).replace(/\s+/g, ' ').slice(0, 300);
const original = Surreal.prototype.query;
Surreal.prototype.query = function (...args) {
  const id = ++n, at = performance.now(); running.set(id, [at, text(args[0])]);
  const result = original.apply(this, args);
  const wrap = p => p.finally(() => { const ms = performance.now() - at; running.delete(id); if (ms > 1000) console.error(`${Math.round(ms)} ms: ${text(args[0])}`); });
  if (result && typeof result.collect === 'function') { const c = result.collect.bind(result); result.collect = (...a) => wrap(c(...a)); return result; }
  return result && typeof result.then === 'function' ? wrap(result) : result;
};
setInterval(() => { for (const [, [at, q]] of running) if (performance.now() - at > 20000) console.error(`still running ${Math.round((performance.now() - at) / 1000)} s: ${q}`); }, 30000).unref();
setTimeout(() => { console.error('time limit'); process.exit(2); }, Number(seconds) * 1000);
const service = new ResearchService({ enabled: true, root, vectorThreads: 2, openTimeoutMs: 120000, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL });
await service.listProjects(); console.error('opened');
if (process.env.WAIT_IDLE) for (let last = process.cpuUsage(), waited = 0; ; waited += 30) {
  await new Promise(done => setTimeout(done, 30000));
  const now = process.cpuUsage(), cpu = (now.user + now.system - last.user - last.system) / 1e6; last = now;
  console.error(`idle wait ${waited + 30} s, cpu ${cpu.toFixed(1)} s`);
  if (cpu < 1.5) break;
}
for (const item of readFileSync(queries, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse)) {
  const at = performance.now(); const result = await service.searchBatch(item.project_id, item.query, [], 10);
  console.error(`${item.qid} ${Math.round(performance.now() - at)} ms, ${result.results.length} hits`);
}
process.exit(0);
