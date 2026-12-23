// Diagnoses B0 misses on the 50 set: gold titles, whether the gold document exists, and titles of B0's top fused hits.
// usage: node diag50.mjs <store-root> <queries50.jsonl> <B0.json> <out.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { RecordId } from 'surrealdb';
import { keepAlive, openStore, q } from './db.mjs';
const [root, qpath, b0path, out] = process.argv.slice(2);
const db = await openStore(root);
const qs = readFileSync(qpath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const b0 = Object.fromEntries(JSON.parse(readFileSync(b0path, 'utf8')).results.map(r => [r.qid, r]));
const doc = async (id) => {
  const [rows] = await q(db, 'SELECT title, url, kind, role FROM ONLY $id', { id: new RecordId('document', id) }).catch(() => [undefined]);
  return rows ?? null;
};
const report = [];
for (const item of qs) {
  const r = b0[item.qid];
  if (r.ranks.fused && r.ranks.graph) continue;
  const gold = [];
  for (const g of item.gold.filter(g => !g.startsWith('http')).slice(0, 4)) gold.push({ id: g, doc: await doc(g) });
  const top = [];
  for (const lane of ['fused', 'graph']) for (const id of (r.top[lane] ?? []).slice(0, 5)) top.push({ lane, id, doc: await doc(id) });
  report.push({ qid: item.qid, fn: item.function, ranks: r.ranks, query: item.query, gold_urls: item.gold.filter(g => g.startsWith('http')).slice(0, 3), gold, top });
}
writeFileSync(out, JSON.stringify(report, null, 1));
console.log(report.length);
clearInterval(keepAlive); process.exit(0);
