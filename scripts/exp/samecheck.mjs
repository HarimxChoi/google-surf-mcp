// Test copy only: for missed questions, how similar is each returned item to the expected one (share of 5-word runs in common).
import { readFileSync } from 'node:fs';
import { RecordId } from 'surrealdb';
import { keepAlive, openStore, q } from './db.mjs';
const [root, qpath, rowsPath, list] = process.argv.slice(2); const db = await openStore(root);
const Q = new Map(readFileSync(qpath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(c => [c.qid, c]));
const R = new Map(readFileSync(rowsPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(r => [r.qid, r]));
const text = async id => {
  if (id.startsWith('http')) { const [d] = await q(db, 'SELECT VALUE record::id(id) FROM document WHERE url = $id LIMIT 1', { id }); return d[0] ? text(d[0]) : undefined; }
  if (id.startsWith('source-')) { const [d] = await q(db, 'SELECT VALUE content_hash FROM project_source_entry WHERE content_hash >= $a AND content_hash < $b LIMIT 1', { a: id.slice(7), b: `${id.slice(7)}g` });
    if (!d[0]) return undefined; const [b] = await q(db, 'SELECT VALUE text FROM $r', { r: [new RecordId('source_body', d[0])] }); return b[0]; }
  const [c] = await q(db, 'SELECT chunk_index, text FROM chunk WHERE document_id = $id ORDER BY chunk_index', { id }); if (c.length) return c.map(x => x.text).join('\n');
  const [e] = await q(db, 'SELECT VALUE content_hash FROM project_source_entry WHERE entry_id = $id LIMIT 1', { id }); return e[0] ? text(`source-${e[0]}`) : undefined;
};
const runs = t => { const w = t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [], s = new Set(); for (let i = 0; i + 5 <= w.length; i++) s.add(w.slice(i, i + 5).join(' ')); return s; };
for (const id of list.split(',')) {
  const gold = []; for (const g of Q.get(id).gold) { const t = await text(g); if (t) gold.push([g, runs(t), t.length]); }
  console.log('##', id, gold.map(([g, s, n]) => `${g.slice(0, 50)} (${n} chars)`).join(' | ') || 'no text found for gold', '| gold ids', Q.get(id).gold.map(g => g.slice(0, 80)).join(' ; '));
  for (const [i, hit] of R.get(id).top.fused.entries()) { const t = await text(hit); if (!t) continue; const s = runs(t);
    const best = Math.max(0, ...gold.map(([, g]) => { let n = 0; for (const x of g) if (s.has(x)) n++; return n / Math.max(1, g.size); })); if (best > 0.2) console.log('  rank', i + 1, hit.slice(0, 24), `covers ${(best * 100).toFixed(0)}% of the expected text`); }
}
await db.close(); clearInterval(keepAlive); process.exit(0);
