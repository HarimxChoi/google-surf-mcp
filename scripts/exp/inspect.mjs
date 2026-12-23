import { keepAlive, openStore, q, WQ } from './db.mjs';
const db = await openStore(process.argv[2]);
const [info] = await q(db, 'INFO FOR DB');
const tables = Object.keys(info.tables ?? {}).sort();
const out = {};
for (const t of tables) {
  const t0 = Date.now();
  const [sample] = await q(db, `SELECT * FROM type::table($t) LIMIT 3`, { t });
  const fields = [...new Set(sample.flatMap(r => Object.keys(r)))].sort();
  const row = { fields };
  if (fields.includes('project_id')) {
    const [c] = await q(db, `SELECT project_id, count() AS n FROM type::table($t) WHERE project_id IN $p GROUP BY project_id`, { t, p: WQ });
    row.wq = Object.fromEntries(c.map(x => [x.project_id, x.n]));
  } else if (fields.includes('project_ids')) {
    const [c] = await q(db, `SELECT count() AS n FROM type::table($t) WHERE project_ids CONTAINSANY $p GROUP ALL`, { t, p: WQ });
    row.wq_any = c[0]?.n ?? 0;
  }
  row.ms = Date.now() - t0;
  out[t] = row;
  console.error(t, JSON.stringify(row).slice(0, 300));
}
console.log(JSON.stringify(out, null, 1));
await db.close();
clearInterval(keepAlive);
