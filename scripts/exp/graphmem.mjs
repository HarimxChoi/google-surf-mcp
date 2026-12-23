// Memory of one project's graph build, step by step. Test copies only. usage: node graphmem.mjs <root> <project>
import { ResearchService } from '../../build/research/service.js';
import { runGraphSidecar } from '../../build/research/graphSidecar.js';
import { DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [root, project] = process.argv.slice(2);
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const service = new ResearchService({ enabled: true, root, openTimeoutMs: 120000, vectorThreads: 2, vectorModel: DEFAULT_RESEARCH_VECTOR_MODEL });
service.recoveredDirtyProjects = true;
let peak = 0; setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 50).unref();
const started = Date.now(); const mb = v => Math.round(v / 2 ** 20);
const mark = name => { const m = process.memoryUsage(); console.log(`${name.padEnd(26)} ${String(Math.round((Date.now() - started) / 1000)).padStart(4)} s  rss ${mb(m.rss)} MB  peak ${mb(peak)} MB  heap ${mb(m.heapUsed)} MB  external ${mb(m.external)} MB`); peak = m.rss; };
mark('start'); await service.listProjects(); mark('open');
const projection = await service.exportGraphProjection([project]); mark('graph objects');
const text = projection.nodes.reduce((sum, node) => sum + (node.text?.length ?? 0), 0);
console.log(`nodes ${projection.nodes.length} edges ${projection.edges.length} text ${mb(text)} M chars, over 2000: ${projection.nodes.filter(n => (n.text?.length ?? 0) > 2000).length}`);
const analysis = await runGraphSidecar(projection); mark('analysis worker');
await service.store.publishGraphProjection(projection, analysis); mark('publish');
process.exit(0);
