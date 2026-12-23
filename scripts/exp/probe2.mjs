// Probes code_symbol duplication, knowledge_job and catalog_revision sizes on a store copy.
import { keepAlive, openStore, q } from './db.mjs';
const [root] = process.argv.slice(2);
const db = await openStore(root);
const out = {};
const projects = await q(db, 'SELECT record::id(id) AS id, active_code_snapshot_id, active_source_snapshot_id FROM project');
out.projects = projects[0];
for (const table of ['code_symbol', 'code_relation']) {
  const [rows] = await q(db, `SELECT project_id, snapshot_id, ${table === 'code_symbol' ? 'symbol_id' : 'relation_id'} AS key FROM ${table}`);
  const per = {};
  for (const r of rows) {
    const p = per[r.project_id] ??= { rows: 0, keys: new Set(), snaps: {} };
    p.rows++; p.keys.add(r.key); p.snaps[r.snapshot_id] = (p.snaps[r.snapshot_id] ?? 0) + 1;
  }
  out[table] = Object.fromEntries(Object.entries(per).map(([k, v]) => {
    const active = projects[0].find(x => x.id === k);
    const act = active?.active_code_snapshot_id ?? active?.active_source_snapshot_id;
    return [k, { rows: v.rows, distinct: v.keys.size, snapshots: Object.keys(v.snaps).length, active_rows: v.snaps[act] ?? 0 }];
  }));
}
// identical-content check on a sample of duplicated symbols
const [dups] = await q(db, `SELECT symbol_id, count() AS n FROM code_symbol GROUP BY symbol_id`);
const multi = dups.filter(d => d.n > 1).slice(0, 300);
let same = 0, diff = 0; const diffFields = {};
for (const d of multi) {
  const [rows] = await q(db, 'SELECT * OMIT id, snapshot_id FROM code_symbol WHERE symbol_id = $s', { s: d.symbol_id });
  const base = JSON.stringify(rows[0]);
  let allSame = true;
  for (const r of rows.slice(1)) if (JSON.stringify(r) !== base) {
    allSame = false;
    for (const k of Object.keys(r)) if (JSON.stringify(r[k]) !== JSON.stringify(rows[0][k])) diffFields[k] = (diffFields[k] ?? 0) + 1;
  }
  allSame ? same++ : diff++;
}
out.symbol_sample = { checked: multi.length, identical: same, different: diff, diff_fields: diffFields };
const [sym1] = await q(db, 'SELECT * FROM code_symbol LIMIT 1');
out.symbol_example_keys = Object.keys(sym1[0] ?? {});
for (const table of ['knowledge_job', 'catalog_revision']) {
  const [rows] = await q(db, `SELECT * OMIT id FROM ${table}`);
  const fields = {}; const groups = {};
  for (const r of rows) {
    const g = table === 'knowledge_job' ? `${r.kind}:${r.status}` : r.kind;
    groups[g] = (groups[g] ?? 0) + 1;
    for (const [k, v] of Object.entries(r)) fields[k] = (fields[k] ?? 0) + JSON.stringify(v ?? null).length;
  }
  out[table] = { rows: rows.length, groups, field_bytes: Object.fromEntries(Object.entries(fields).sort((a, b) => b[1] - a[1]).slice(0, 12)) };
}
const [cur] = await q(db, 'SELECT count() AS n FROM catalog_revision WHERE revision_id IN (SELECT VALUE current_revision_id FROM catalog_asset) GROUP ALL');
out.catalog_revision.current = cur[0]?.n;
console.log(JSON.stringify(out, null, 1));
clearInterval(keepAlive); process.exit(0);
