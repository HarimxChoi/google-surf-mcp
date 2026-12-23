import { ResearchService } from '../../build/research/service.js';
const [root, label, query, openMs, ...env] = process.argv.slice(2);
for (const pair of env) { const [k, v] = pair.split('='); process.env[k] = v; }
const keep = setInterval(() => {}, 1000), t = Date.now(), at = m => console.log(label, m, Date.now() - t, 'ms');
setTimeout(() => { at('HUNG'); process.exit(1); }, 20000);
const s = new ResearchService({ enabled: true, root, ...(Number(query) ? { queryTimeoutMs: Number(query) } : {}), ...(Number(openMs) ? { openTimeoutMs: Number(openMs) } : {}) });
const db = await s.maintenanceStore().open(); at('open');
const [info] = await db.query('INFO FOR DB').collect(); at(`info ${Object.keys(info.tables).length}`);
await db.query('SELECT count() AS n FROM document GROUP ALL').collect(); at('count');
process.exit(0);
