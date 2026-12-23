// Rank of the answer record in the keyword list under different ways to add up its passages. usage: docscore.mjs <root> <queries.jsonl> <out.jsonl>
import { readFileSync, writeFileSync } from 'node:fs'; import { ResearchService } from '../../build/research/service.js'; import { queryWords } from '../../build/research/anyWords.js';
const [root, queries, out] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000 }); s.recoveredDirtyProjects = true; const db = await s.maintenanceStore().open();
const cases = readFileSync(queries, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)), active = new Map(), rows = [];
const cache = new Map(), look = async w => { if (!cache.has(w)) cache.set(w, (await db.query('SELECT document_id, chunk_index, chunk_set_id, search::score(0) AS score FROM chunk WHERE text @0@ $w', { w }).collect())[0]); return cache.get(w); };
for (const c of cases) { if (!active.has(c.project_id)) active.set(c.project_id, new Map((await db.query("SELECT document_id, active_chunk_set_id FROM project_document WHERE project_id = $p AND state = 'lexical_active'", { p: c.project_id }).collect())[0].map(r => [r.document_id, r.active_chunk_set_id])));
  const docs = active.get(c.project_id), gold = c.gold.find(g => g.startsWith('catalog-')), result = {}, t = Date.now();
  for (const [label, text] of [['q', c.query], ...(c.variants ?? []).map(v => ['tr', v])]) {
    const words = queryWords(text), perChunk = new Map(), perDoc = new Map(), hitWords = new Map();
    for (const forms of words) { const chunk = new Map(), doc = new Map();
      for (const f of forms) for (const r of await look(f)) { if (docs.get(r.document_id) !== r.chunk_set_id || !docs.has(r.document_id)) continue; const k = `${r.document_id}\0${r.chunk_index}`, v = Number(r.score); if (v > (chunk.get(k) ?? 0)) chunk.set(k, v); if (v > (doc.get(r.document_id) ?? 0)) doc.set(r.document_id, v); }
      for (const [k, v] of chunk) perChunk.set(k, (perChunk.get(k) ?? 0) + v); for (const [k, v] of doc) { perDoc.set(k, (perDoc.get(k) ?? 0) + v); hitWords.set(k, (hitWords.get(k) ?? 0) + 1); } }
    const bestChunk = new Map(); for (const [k, v] of perChunk) { const d = k.split('\0')[0]; if (v > (bestChunk.get(d) ?? 0)) bestChunk.set(d, v); }
    const rank = score => { const mine = score(gold); return mine === undefined || Number.isNaN(mine) || !bestChunk.has(gold) ? 0 : 1 + [...bestChunk.keys()].filter(d => score(d) > mine).length; };
    result[label] = { words: words.length, hit: hitWords.get(gold) ?? 0, chunk: rank(d => bestChunk.get(d)), doc: rank(d => perDoc.get(d)), half: rank(d => bestChunk.get(d) + perDoc.get(d)), cover: rank(d => bestChunk.get(d) * (hitWords.get(d) / words.length)) }; }
  rows.push({ qid: c.qid, lang: c.lang, ...result }); console.log(c.qid, c.lang, JSON.stringify(result), Date.now() - t, 'ms'); }
writeFileSync(out, rows.map(r => JSON.stringify(r)).join('\n'));
const top = (label, key, n) => rows.filter(r => r[label] && r[label][key] > 0 && r[label][key] <= n).length; for (const label of ['q', 'tr']) for (const key of ['chunk', 'doc', 'half', 'cover']) console.log(label, key, 'top1', top(label, key, 1), 'top5', top(label, key, 5), 'top10', top(label, key, 10), 'top30', top(label, key, 30), 'of', rows.filter(r => r[label]).length); process.exit(0);
