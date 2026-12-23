import { ResearchService } from '../../build/research/service.js';
const [root, ...projects] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const service = new ResearchService({ enabled: true, root, openTimeoutMs: 120000 }); service.recoveredDirtyProjects = true;
for (const p of projects) { const g = await service.exportGraphProjection([p]); console.log(p, g.projection_id, g.nodes.length, g.edges.length); }
process.exit(0);
