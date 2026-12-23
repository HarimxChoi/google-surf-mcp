// Test copies only: fields and sizes of project_memory answers. usage: pmsize.mjs <root> <project>
import { ResearchService } from '../../build/research/service.js'; import { projectMemoryTool } from '../../build/research/tools.js';
const [root, p] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000, fastSearch: true, vectorModel: '' }); s.recoveredDirtyProjects = true; await s.listProjects(); const b = v => Buffer.byteLength(JSON.stringify(v) ?? '');
const show = (v, d = 0, pre = '') => { if (Array.isArray(v)) { if (v.length && typeof v[0] === 'object' && d < 3) { console.log(`${pre}[${v.length}] first:`); show(v[0], d + 1, pre + '  '); } return; } for (const [k, x] of Object.entries(v)) { if (b(x) < 30 && d > 2) continue; console.log(`${pre}${k} ${b(x)}${typeof x === 'string' && x.length < 70 && /hash|_at|state|status|kind|freshness|policy/.test(k) ? ' = ' + x : ''}`); if (x && typeof x === 'object' && b(x) > 150 && d < 3) show(x, d + 1, pre + '  '); } };
const run = async (name, a) => { const r = (await projectMemoryTool(a, s)).structuredContent; console.log(`\n#### ${name} ${b(r)} bytes`); show(r); return r; };
const [asset] = await s.maintenanceStore().listCatalogAssets(p, { limit: 1 });
await run('show all', { action: 'show' }); await run('show one', { action: 'show', project_id: p }); await run('get', { action: 'get', project_id: p, record_id: asset.asset_id }); await run('get query', { action: 'get', project_id: p, record_id: asset.asset_id, query: 'result' });
const id = `size-${Date.now()}`; await run('record', { action: 'record', record_type: 'catalog', operation: 'create', asset_kind: 'method', project_id: p, asset_id: id, idempotency_key: id, expected_revision: 0, body: 'A short note about sizes.', fields: { title: 'Size note' } });
await run('context', { action: 'context', project_id: p }); await s.close(); process.exit(0);
