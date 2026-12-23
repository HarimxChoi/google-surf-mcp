// Opens a store and times one vector search every minute, to see when queued vectors reach the graph. Test copies only.
// usage: node knnwait.mjs <store-root> <minutes>
import { ResearchService } from '../../build/research/service.js';
import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, minutes] = process.argv.slice(2);
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const service = new ResearchService({ enabled: true, root, vectorThreads: 2, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL });
const db = await service.maintenanceStore().open(), started = Date.now();
const vector = Array.from({ length: 384 }, (_, i) => Math.sin(i + 1));
for (let fast = 0, last = process.cpuUsage(); Date.now() - started < Number(minutes) * 60000;) {
  const at = performance.now();
  await db.query('SELECT item_id FROM retrieval_vector WHERE embedding <|10, 40|> $v', { v: vector }).collect();
  const ms = Math.round(performance.now() - at), now = process.cpuUsage();
  console.log(`${Math.round((Date.now() - started) / 1000)} s: knn ${ms} ms, cpu ${((now.user + now.system - last.user - last.system) / 1e6).toFixed(0)} s`);
  last = now; fast = ms < 1000 ? fast + 1 : 0;
  if (fast >= 3) break;
  await new Promise(done => setTimeout(done, 60000));
}
process.exit(0);
