// Test copies only: uses a store through the broker, leaves it alone, and watches the automatic compaction. usage: node autorun.mjs <root> <idle ms> [disturb after s] 
import { createSharedResearchService } from '../../build/research/broker.js'; import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js'; import { readAutoCompact, autoCompactNotice } from '../../build/research/autoCompact.js'; import { readCompactMarker } from '../../build/research/compactMarker.js';
const [root, idle, disturb] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no'); process.env.CI = '1';
const make = () => createSharedResearchService({ enabled: true, root, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL, vectorThreads: 4, queryTimeoutMs: 120000, openTimeoutMs: 300000 }, { idleMs: 3000, autoCompact: true, autoCompactIdleMs: +idle, workerSoftMemoryBytes: 4096 * 2 ** 20 });
const t0 = Date.now(), at = () => ((Date.now() - t0) / 1000).toFixed(0).padStart(5) + ' s', q = 'kernel latency on small models', p = 'project-a';
const ask = async label => { const s = make(), t = Date.now(); try { const r = await s.searchBatch(p, q, [], 5); console.log(at(), label, r.results.length, 'results', Date.now() - t, 'ms', r.degraded_lanes.join()); } catch (e) { console.log(at(), label, 'error', Date.now() - t, 'ms', String(e.message).slice(0, 160)); } console.log('   notice:', autoCompactNotice(root)?.slice(0, 200)); await s.close(); };
await ask('first question'); let last = '', disturbed = !disturb;
for (;;) { const s = readAutoCompact(root); if (s?.status !== last) { last = s?.status; console.log(at(), JSON.stringify(s)); }
  if (!disturbed && last === 'running' && Date.now() - Date.parse(s.at) > disturb * 1000) { disturbed = true; await ask('question during the run'); }
  if (last === 'done' || last === 'blocked') break; if (Date.now() - t0 > 28 * 60000) { console.log('gave up'); break; } await new Promise(r => setTimeout(r, 1000)); }
console.log('waiting to be indexed', readCompactMarker(root)?.waiting?.length); await ask('after the run'); process.exit(0);
