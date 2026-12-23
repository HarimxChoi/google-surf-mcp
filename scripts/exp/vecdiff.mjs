// Test copies only: which vectors of the old store could have been kept. usage: node vecdiff.mjs <old root> <new root>
import { fork } from 'node:child_process'; import { writeFileSync, readFileSync } from 'node:fs';
import { ResearchStore } from '../../build/research/store.js';
const [a, b, only] = process.argv.slice(2); for (const r of [a, b]) if (/google-surf-mcp[\\/]research/i.test(r)) throw new Error('no');
const tmp = n => `./test-results/vecdiff-${n}.json`;
if (only) { setInterval(() => {}, 1000); const s = new ResearchStore(only === '1' ? a : b, undefined, Infinity, undefined, undefined, undefined, 3_600_000); s.wordsInMemory = true; const db = await s.open();
  const q = async t => (await db.query(t).collect())[0];
  writeFileSync(tmp(only), JSON.stringify({ items: await q("SELECT project_id, item_id, source_id, text_hash, embedding_model, embedding_hash FROM retrieval_item WHERE source_family = 'document'"), vectors: await q("SELECT project_id, item_id, embedding_model, content_hash FROM retrieval_vector WHERE source_family = 'document'") })); process.exit(0); }
for (const n of ['1', '2']) await new Promise(r => fork(process.argv[1], [a, b, n], { execArgv: ['--max-old-space-size=8192'] }).once('exit', r));
const [o, n] = ['1', '2'].map(x => JSON.parse(readFileSync(tmp(x)))), k = r => `${r.project_id}\0${r.item_id}`, short = m => (m ?? 'none').replace(/[0-9a-f]{20,}/g, h => h.slice(0, 6));
const count = l => l.reduce((m, x) => (m[x] = (m[x] ?? 0) + 1, m), {});
console.log('old items', o.items.length, count(o.items.map(r => short(r.embedding_model))), 'old vectors', o.vectors.length, count(o.vectors.map(r => short(r.embedding_model))));
const oi = new Map(o.items.map(r => [k(r), r])), ov = new Set(o.vectors.map(k)); const byHash = new Map(o.items.filter(r => ov.has(k(r))).map(r => [r.text_hash, r]));
console.log('new items', n.items.length, count(n.items.map(r => { const p = oi.get(k(r)); return !p ? (byHash.has(r.text_hash) ? 'new id, same text had a vector' : 'new') : p.text_hash !== r.text_hash ? (byHash.has(r.text_hash) ? 'changed, same text had a vector' : 'changed') : ov.has(k(r)) ? (p.embedding_model ? `same with vector ${short(p.embedding_model)}` : 'same, vector but no label on item') : 'same without vector'; })));
console.log('distinct texts among new items', new Set(n.items.map(r => r.text_hash)).size);
process.exit(0);
