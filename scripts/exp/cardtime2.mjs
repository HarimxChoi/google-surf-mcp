import { ResearchService } from '../../build/research/service.js';
const [root, p] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000 }).maintenanceStore(); await s.open(); let t = Date.now(); const lap = n => { console.log(n, Date.now() - t, 'ms'); t = Date.now(); };
const e = await s.listCodeSourceEntries(p); lap(`entries ${e.length} bytes ${e.reduce((a, x) => a + (x.size ?? 0), 0)}`);
const hashes = [...new Set(e.map(x => x.content_hash))].slice(0, 400); const b = await s.readSourceBodies(hashes); lap(`400 bodies ${b.size}`);
const l = await s.loadCodeSourceBodies(e.slice(0, 400)); lap(`load 400 ${l.length}`); process.exit(0);
