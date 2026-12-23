// Times opening, one body word search, one chunk word search and one vector search, with the process CPU used meanwhile. Test copies only.
import { ResearchService } from '../../build/research/service.js';
const [root] = process.argv.slice(2);
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const service = new ResearchService({ enabled: true, root, openTimeoutMs: 600000, queryTimeoutMs: 600000 });
let last = process.cpuUsage(), t0 = performance.now();
const mark = label => { const now = process.cpuUsage(); console.log(`${label}: ${Math.round(performance.now() - t0)} ms, cpu ${((now.user + now.system - last.user - last.system) / 1e6).toFixed(1)} s`); last = now; t0 = performance.now(); };
const db = await service.maintenanceStore().open(); mark('open');
const v = Array.from({ length: 384 }, (_, i) => Math.sin(i + 1));
for (let round = 1; round <= 2; round++) {
  const [b] = await db.query("SELECT count() AS n FROM source_body WHERE text @0@ 'partner' GROUP ALL").collect(); mark(`round ${round} body word (${b?.[0]?.n})`);
  const [c] = await db.query("SELECT count() AS n FROM chunk WHERE text @0@ 'partner' GROUP ALL").collect(); mark(`round ${round} chunk word (${c?.[0]?.n})`);
  await db.query('SELECT item_id FROM retrieval_vector WHERE embedding <|10, 40|> $v', { v }).collect(); mark(`round ${round} vector`);
}
await new Promise(done => setTimeout(done, 60000)); mark('idle minute');
process.exit(0);
