// Test copy only: for code questions, shows each gold file, whether it is searchable, and which question words it contains.
import { readFileSync } from 'node:fs';
import { keepAlive, openStore, q } from './db.mjs';
const [root, qpath, list] = process.argv.slice(2), want = new Set(list.split(','));
const db = await openStore(root);
for (const c of readFileSync(qpath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(c => want.has(c.qid))) {
  console.log('##', c.qid, c.query, '| gold', c.gold.length);
  const words = c.query.toLowerCase().match(/[a-z0-9][a-z0-9._-]*/g).filter(w => w.length > 2);
  for (const g of c.gold) {
    const isFile = g.startsWith('source-');
    const [e] = isFile
      ? await q(db, "SELECT entry_id, project_id, root, path, content_hash, active, searchable, kind FROM project_source_entry WHERE content_hash >= $a AND content_hash < $b", { a: g.slice(7), b: g.slice(7) + 'g' })
      : await q(db, 'SELECT entry_id, project_id, root, path, content_hash, active, searchable, kind FROM project_source_entry WHERE entry_id = $g LIMIT 3', { g });
    const [s] = isFile || e.length ? [[]] : await q(db, 'SELECT name, kind, source_entry_id, project_id, snapshot_id FROM code_symbol WHERE symbol_id = $g LIMIT 1', { g });
    const [d] = isFile || e.length || s.length ? [[]] : await q(db, 'SELECT title, kind FROM type::record("document", $g)', { g });
    const hash = e[0]?.content_hash; const [b] = hash ? await q(db, 'SELECT string::len(text) AS n, text FROM type::record("source_body", $h)', { h: hash }) : [[]];
    const text = b[0]?.text?.toLowerCase();
    console.log('  ', g.slice(0, 32), '|', e.slice(0, 2).map(x => `${x.project_id.slice(0, 18)} ${x.root}/${x.path} active=${x.active} searchable=${x.searchable} ${x.kind}`).join(' ; ') || (s[0] ? `symbol ${s[0].name} (${s[0].kind}) in ${s[0].source_entry_id}` : d[0] ? `document ${d[0].title}` : 'NOT FOUND'),
      '| body', b[0]?.n ?? 'none', text ? '| missing words: ' + words.filter(w => !text.includes(w)).join(',') : '');
  }
}
clearInterval(keepAlive); process.exit(0);
