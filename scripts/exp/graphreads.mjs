// Size of each table a graph build reads. Test copies only. usage: node graphreads.mjs <root> <project>
import { ResearchService } from '../../build/research/service.js';
const [root, project] = process.argv.slice(2);
if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const service = new ResearchService({ enabled: true, root, openTimeoutMs: 120000 }); service.recoveredDirtyProjects = true;
await service.listProjects(); const s = service.store;
for (const [name, read] of Object.entries({ snapshots: () => s.listProjectSourceSnapshots(project), entries: () => s.listProjectSourceEntries(project), documents: () => s.listProjectDocuments(project),
  entities: () => s.listEntities(project), aliases: () => s.listEntityAliases(project), evidence: () => s.listEvidence(project), assertions: () => s.listAssertions(project),
  symbols: () => s.listCodeSymbols(project), relations: () => s.listCodeRelations(project), catalog: () => s.listCatalogGraphRecords(project) })) {
  const before = process.memoryUsage().rss, t = Date.now(), rows = await read();
  const list = Array.isArray(rows) ? rows : Object.values(rows).flat(), sizes = {};
  for (const row of list) for (const [k, v] of Object.entries(row)) sizes[k] = (sizes[k] ?? 0) + (JSON.stringify(v)?.length ?? 0);
  const top = Object.entries(sizes).sort((a, b) => b[1] - a[1]);
  console.log(`${name.padEnd(10)} rows ${String(list.length).padStart(7)}  ${((Date.now() - t) / 1000).toFixed(1)} s  json ${(top.reduce((a, b) => a + b[1], 0) / 2 ** 20).toFixed(1)} MB  rss +${Math.round((process.memoryUsage().rss - before) / 2 ** 20)} MB  | ${top.slice(0, 6).map(([k, v]) => `${k} ${(v / 2 ** 20).toFixed(1)}`).join(', ')}`);
}
process.exit(0);
