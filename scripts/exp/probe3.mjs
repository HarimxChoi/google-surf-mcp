// One-pass probe: code_symbol/code_relation duplication by snapshot, content identity across snapshots,
// and field sizes of knowledge_job and catalog_revision.
import { createHash } from 'node:crypto';
import { keepAlive, openStore, q } from './db.mjs';
const [root] = process.argv.slice(2);
const db = await openStore(root);
const out = {};
const [projects] = await q(db, 'SELECT record::id(id) AS id, active_code_snapshot_id, active_source_snapshot_id FROM project');
const activeOf = Object.fromEntries(projects.map(p => [p.id, p.active_code_snapshot_id ?? p.active_source_snapshot_id]));
for (const [table, key] of [['code_symbol', 'symbol_id'], ['code_relation', 'relation_id']]) {
  const per = {};
  const content = new Map();
  let bytes = 0;
  for (let start = 0; ; start += 20000) {
    const [rows] = await q(db, `SELECT * OMIT id FROM ${table} START ${start} LIMIT 20000`);
    if (!rows.length) break;
    for (const r of rows) {
      const { snapshot_id, ...rest } = r;
      const json = JSON.stringify(rest);
      bytes += json.length;
      const p = per[r.project_id] ??= { rows: 0, active_rows: 0, keys: new Set(), snaps: new Set() };
      p.rows++; p.keys.add(r[key]); p.snaps.add(snapshot_id);
      if (snapshot_id === activeOf[r.project_id]) p.active_rows++;
      const h = createHash('sha1').update(json).digest('hex');
      const k = `${r.project_id}\0${r[key]}`;
      const set = content.get(k) ?? new Set(); set.add(h); content.set(k, set);
    }
    console.error(`${table} ${start + rows.length}`);
  }
  let variants = 0, multi = 0;
  for (const s of content.values()) { variants += s.size; if (s.size > 1) multi++; }
  out[table] = {
    json_bytes: bytes, distinct_contents: variants, keys_with_changed_content: multi,
    projects: Object.fromEntries(Object.entries(per).map(([k, v]) => [k, { rows: v.rows, active_rows: v.active_rows, distinct_keys: v.keys.size, snapshots: v.snaps.size }])),
  };
}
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
const [cur] = await q(db, 'SELECT VALUE current_revision_id FROM catalog_asset');
out.catalog_revision.current = cur.length;
console.log(JSON.stringify(out, null, 1));
clearInterval(keepAlive); process.exit(0);
