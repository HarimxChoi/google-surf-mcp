// Test copy only: what is stored for the gold documents of chosen questions, and whether each is searchable.
import { readFileSync } from 'node:fs';
import { RecordId } from 'surrealdb';
import { keepAlive, openStore, q } from './db.mjs';
const [root, qpath, list] = process.argv.slice(2), want = new Set(list.split(','));
const db = await openStore(root);
for (const c of readFileSync(qpath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(c => want.has(c.qid))) {
  console.log('##', c.qid, c.query.slice(0, 110));
  for (const g of c.gold.filter(g => !g.startsWith('http')).slice(0, 3)) {
    const [d] = await q(db, 'SELECT * FROM $id', { id: new RecordId('document', g) });
    if (!d[0]) { console.log('  ', g.slice(0, 40), 'not a document row'); continue; }
    const [m] = await q(db, 'SELECT state, active_chunk_set_id FROM project_document WHERE document_id = $g AND project_id = $p', { g, p: c.project_id });
    const [n] = await q(db, 'SELECT count() AS n FROM chunk WHERE document_id = $g GROUP ALL', { g });
    const { title, description, abstract, snippet, content } = d[0];
    console.log('  ', g.slice(0, 12), m[0]?.state, 'chunks', n[0]?.n ?? 0, '|', (title ?? '').slice(0, 60), '| description:', String(description ?? abstract ?? snippet ?? '').slice(0, 160), '| fields:', Object.keys(d[0]).join(','));
  }
}
clearInterval(keepAlive); process.exit(0);
