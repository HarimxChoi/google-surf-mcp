import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
for (const t of ['retrieval_item', 'retrieval_vector', 'retrieval_exact', 'graph_search_node', 'chunk', 'code_symbol', 'catalog_revision']) {
  const [[row]] = await q(db, `SELECT * FROM ${t} LIMIT 1`);
  const view = Object.fromEntries(Object.entries(row ?? {}).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 50) : Array.isArray(v) ? `[${v.length}]` : (v && typeof v === 'object' ? '{..}' : v)]));
  console.log(t, JSON.stringify(view).slice(0, 600));
}
const [fam] = await q(db, 'SELECT source_family, count() AS n FROM retrieval_vector GROUP BY source_family');
console.log('vector families', JSON.stringify(fam));
const [ifam] = await q(db, 'SELECT source_family, count() AS n FROM retrieval_item GROUP BY source_family');
console.log('item families', JSON.stringify(ifam));
const [gk] = await q(db, 'SELECT kind, count() AS n FROM graph_search_node GROUP BY kind');
console.log('graph row kinds', JSON.stringify(gk));
await db.close(); clearInterval(keepAlive); process.exit(0);
