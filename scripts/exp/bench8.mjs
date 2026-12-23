import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
const forms = {
  by_id: `SELECT record::id(id) AS content_hash, search::score(0) AS score FROM source_body WHERE text @0@ $q`,
  id_only: `SELECT id, search::score(0) AS score FROM source_body WHERE text @0@ $q`,
  id_top: `SELECT id, search::score(0) AS score FROM source_body WHERE text @0@ $q ORDER BY score DESC LIMIT 600`,
  current: `SELECT content_hash, search::score(0) AS score FROM source_body WHERE text @0@ $q ORDER BY score DESC, content_hash ASC LIMIT 400`,
};
const terms = [['CPU', 'by_id'], ['GPU', 'id_only'], ['OS', 'id_top'], ['RAM', 'current'], ['LLM', 'current'], ['CPU', 'current'], ['GPU', 'current'], ['OS', 'current']];
for (const [term, f] of terms) {
  const [[c]] = await q(db, 'SELECT count() AS n FROM source_body WHERE text @0@ $q GROUP ALL', { q: term });
  const s = Date.now(); const r = (await q(db, forms[f], { q: term }))[0];
  console.log(term, f, Date.now() - s, 'ms rows', r.length, 'matches', c?.n);
}
console.log(JSON.stringify((await q(db, forms.id_top + ' EXPLAIN', { q: 'OS' })).at(-1)).slice(0, 700));
clearInterval(keepAlive); process.exit(0);
