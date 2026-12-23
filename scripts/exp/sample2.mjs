// Samples new targets for the second question set: functions and records not used before. usage: node sample2.mjs <root> <old items.jsonl> <out.jsonl>
import { createHash } from 'node:crypto'; import { readFileSync, writeFileSync } from 'node:fs';
import { ResearchService } from '../../build/research/service.js'; import { functionCards } from '../../build/research/functionCards.js';
const [root, old, out] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('refusing to open the live store');
const service = new ResearchService({ enabled: true, root, openTimeoutMs: 300000 }); service.recoveredDirtyProjects = true;
const store = service.maintenanceStore(), db = await store.open(), used = new Set(readFileSync(old, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).item_id));
const order = (id, seed) => createHash('sha256').update(`${seed}\0${id}`).digest('hex');
const PLAN = [['project-a', 30, 30], ['project-b', 26, 0], ['project-c', 9, 0], ['project-d', 0, 30], ['project-e', 0, 15]];
const items = [];
for (const [p, codes, records] of PLAN) {
  if (!codes && !records) continue;
  const files = !codes ? [] : (await store.listCodeSourceBodies(p)).sources, symbols = codes ? await store.listCodeSymbols(p) : [], cards = functionCards(files, symbols);
  const groups = new Map(); for (const c of cards) { const g = groups.get(c.clone); if (g) g.push(c); else groups.set(c.clone, [c]); }
  const usedNames = new Set([...used].filter(id => id.startsWith('code:')).map(id => id.slice(5)));
  const usedAt = new Set(symbols.filter(s => usedNames.has(s.symbol_id)).map(s => `${s.source_entry_id}:${s.start_line}`));
  const usedClones = new Set(cards.filter(c => usedAt.has(`${c.entry_id}:${c.start_line}`)).map(c => c.clone));
  let n = 0; for (const [clone, group] of [...groups].filter(([c, g]) => !usedClones.has(c) && g[0].end_line - g[0].start_line >= 4).sort((a, b) => order(a[0], 'code2') < order(b[0], 'code2') ? -1 : 1)) {
    if (n++ >= codes) break; const c = group[0];
    items.push({ item_id: `code2:${clone}`, project_id: p, stratum: 'code', title: `${c.path} :: ${c.name}`, excerpt: c.text.slice(0, 1500), copies: group.length,
      gold: [...new Set(group.flatMap(g => [g.entry_id, `https://x/${g.entry_id}`]))].filter(v => !v.startsWith('https')) }); }
  const [assets] = await db.query("SELECT asset_id, kind, current_revision_id FROM catalog_asset WHERE project_id = $p AND status != 'deleted'", { p }).collect();
  let r = 0; for (const a of assets.filter(a => a.current_revision_id && !used.has(`record:${a.asset_id}`)).sort((x, y) => order(x.asset_id, 'rec2') < order(y.asset_id, 'rec2') ? -1 : 1)) {
    if (r >= records) break; const rec = await store.getCatalogRecord(p, a.asset_id, undefined, 0, 65536).catch(() => undefined); if (!rec) continue;
    const text = `${JSON.stringify(rec.revision.fields)}\n${rec.body ?? ''}`; if (text.length < 200) continue; r++;
    items.push({ item_id: `record2:${a.asset_id}`, project_id: p, stratum: 'record', kind: a.kind, title: String(rec.revision.fields.title ?? rec.revision.fields.name ?? a.asset_id).slice(0, 200), excerpt: text.slice(0, 1800),
      gold: [a.asset_id, rec.revision.revision_id, `catalog-${createHash('sha256').update(a.asset_id).digest('hex').slice(0, 32)}`] }); }
  console.log(p, 'cards', cards.length, 'distinct', groups.size, 'assets', assets.length, 'taken', n && Math.min(n, codes), r);
}
writeFileSync(out, items.map(i => JSON.stringify(i)).join('\n') + '\n'); console.log('items', items.length); process.exit(0);
