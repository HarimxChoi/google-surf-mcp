// Test copy only: file ranking from summed word scores, then rescoring of the best files by their best passage.
import { readFileSync } from 'node:fs';
import { RecordId } from 'surrealdb';
import { keepAlive, openStore, q } from './db.mjs';
import { mapLimited, PathIndex, queryWords, sumWordScores } from '../../build-scripts/src/research/anyWords.js';
const [root, qpath, showMisses] = process.argv.slice(2); const db = await openStore(root);
const cases = readFileSync(qpath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const N = 51071, tok = t => t.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase().match(/[\p{L}\p{M}]+|\p{N}+/gu) ?? [];
const paths = new Map(), bodies = new Map();
const entriesOf = async p => { if (!paths.has(p)) { const [e] = await q(db, 'SELECT content_hash, path, root, entry_id, active, searchable FROM project_source_entry WHERE project_id = $p', { p });
  const use = e.filter(x => x.active === true && x.searchable === true), by = new Map(); for (const x of use) { const l = by.get(x.content_hash) ?? []; l.push(x); by.set(x.content_hash, l); }
  paths.set(p, { index: new PathIndex(use.length, use), by }); } return paths.get(p); };
const VARIANTS = { file: () => 0, 'passage only': 1, 'half passage': 0.5, 'passage 0.7': 0.7 };
const LINES = [30, 60], TOP = [50, 200], ranks = {}, times = [];
for (const c of cases) {
  const { index, by } = await entriesOf(c.project_id), words = queryWords(c.query), spell = [...new Set(words.flat())];
  const rows = new Map(await mapLimited(spell, 4, async w => [w, (await q(db, 'SELECT VALUE [record::id(id), search::score(0)] FROM source_body WHERE text @0@ $w', { w }))[0]]));
  const total = new Map(sumWordScores(words, rows, r => by.has(r[0]) ? r[0] : undefined, r => Number(r[1])).map(([h, e]) => [h, e.score]));
  for (const [h, e] of sumWordScores(words, new Map(spell.map(w => [w, index.lookup(w)])), r => r.content_hash, r => r.score)) total.set(h, (total.get(h) ?? 0) + e.score);
  const base = [...total].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const gold = new Set(c.gold), isGold = h => gold.has(`source-${h.slice(0, 24)}`) || by.get(h).some(x => gold.has(x.entry_id)) || [...gold].some(g => g.startsWith('source-') && h.startsWith(g.slice(7)));
  const put = (name, list) => { const r = list.findIndex(([h]) => isGold(h)) + 1; (ranks[name] ??= []).push([c.qid, r]); };
  put('file', base);
  const t = performance.now(), want = base.slice(0, Math.max(...TOP)).map(([h]) => h);
  const [texts] = await q(db, 'SELECT content_hash, text FROM $r WHERE id != NONE', { r: want.map(h => new RecordId('source_body', h)) }); const loaded = performance.now() - t;
  const idf = new Map(words.map(f => { const df = Math.max(...f.map(w => rows.get(w).length)); return [f[0], Math.log(1 + (N - df + 0.5) / (df + 0.5))]; }));
  for (const size of LINES) {
    const best = new Map();
    for (const { content_hash: h, text } of texts) {
      const lines = text.split('\n'), hits = []; // [line, word index]
      const forms = words.map(f => f.map(w => tok(w)));
      lines.forEach((line, n) => { if (line.length > 4000) line = line.slice(0, 4000); const s = new Set(tok(line)); forms.forEach((fs, w) => { if (fs.some(ts => ts.length && ts.every(x => s.has(x)))) hits.push([n, w]); }); });
      let left = 0, score = 0; const count = new Map();
      const value = () => { let v = 0; for (const [w, k] of count) v += idf.get(words[w][0]) * k * 2.2 / (k + 1.2); return v; };
      for (let right = 0; right < hits.length; right++) { const [n, w] = hits[right]; count.set(w, (count.get(w) ?? 0) + 1);
        while (hits[left][0] <= n - size) { const x = hits[left++][1], k = count.get(x) - 1; if (k) count.set(x, k); else count.delete(x); } score = Math.max(score, value()); }
      best.set(h, score);
    }
    for (const top of TOP) for (const mix of [0.5, 0.7, 1]) {
      const head = base.slice(0, top), m = Math.max(...head.map(x => x[1])), pm = Math.max(1e-9, ...head.map(([h]) => best.get(h) ?? 0));
      put(`top ${top} lines ${size} passage ${mix}`, head.map(([h, s]) => [h, (1 - mix) * s / m + mix * (best.get(h) ?? 0) / pm]).sort((a, b) => b[1] - a[1]));
    }
  }
  times.push([Math.round(loaded), Math.round(performance.now() - t)]);
}
for (const [name, r] of Object.entries(ranks)) console.log(name.padEnd(34), 'top3', r.filter(x => x[1] && x[1] <= 3).length, 'top10', r.filter(x => x[1] && x[1] <= 10).length, 'top30', r.filter(x => x[1] && x[1] <= 30).length, 'of', r.length, showMisses ? r.map(x => `${x[0]}:${x[1]}`).join(' ') : '');
console.log('load ms / total ms (4 settings)', times.map(x => x.join('/')).join(' '));
await db.close(); clearInterval(keepAlive); process.exit(0);
