// Test copy only: times AND full-text matching for single terms and short phrases.
import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
for (const term of process.argv.slice(3)) {
  let s = Date.now(); const [c] = await q(db, `SELECT count() AS n FROM chunk WHERE text @0@ $q GROUP ALL`, { q: term }); const cm = Date.now() - s;
  s = Date.now(); await q(db, `SELECT document_id, search::score(0) AS score FROM chunk WHERE text @0@ $q ORDER BY score DESC LIMIT 80`, { q: term }); const sm = Date.now() - s;
  s = Date.now(); await q(db, `SELECT document_id FROM chunk WHERE text @0@ $q LIMIT 80`, { q: term }); const nm = Date.now() - s;
  s = Date.now(); const [g] = await q(db, `SELECT count() AS n FROM graph_search_node WHERE text @0@ $q GROUP ALL`, { q: term }); const gm = Date.now() - s;
  console.log(JSON.stringify({ term, matches: c[0]?.n ?? 0, count_ms: cm, scored_top80_ms: sm, unscored_80_ms: nm, graph_matches: g[0]?.n ?? 0, graph_ms: gm }));
}
clearInterval(keepAlive); process.exit(0);
