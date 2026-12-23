// Item SYM (lossless form): keeps one code_symbol / code_relation row per (project, key, content);
// every other (snapshot, key) pair becomes a small membership row pointing at the kept row.
// The active snapshot's rows are always the kept ones, so readers of the active snapshot see the same rows.
// usage: node sym_dedup.mjs <store-root> <out.json>
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { keepAlive, openStore, q } from './db.mjs';

const [root, out] = process.argv.slice(2);
const db = await openStore(root);
const [projects] = await q(db, 'SELECT record::id(id) AS id, active_code_snapshot_id, active_source_snapshot_id FROM project');
const activeOf = Object.fromEntries(projects.map(p => [p.id, p.active_code_snapshot_id ?? p.active_source_snapshot_id]));
const log = { root, tables: {} };
for (const [table, key] of [['code_symbol', 'symbol_id'], ['code_relation', 'relation_id']]) {
  const keep = new Map();
  const rows = [];
  for (let start = 0; ; start += 20000) {
    const [page] = await q(db, `SELECT * FROM ${table} START ${start} LIMIT 20000`);
    if (!page.length) break;
    for (const r of page) {
      const { id, snapshot_id, ...rest } = r;
      const group = `${r.project_id}\0${r[key]}\0${createHash('sha1').update(JSON.stringify(rest)).digest('hex')}`;
      const active = snapshot_id === activeOf[r.project_id];
      rows.push({ id, snapshot_id, project_id: r.project_id, key: r[key], group });
      const cur = keep.get(group);
      if (!cur || (active && !cur.active)) keep.set(group, { id, active });
    }
  }
  const [done] = await q(db, `SELECT snapshot_id, ${key} AS key FROM ${table}_member`).catch(() => [[]]);
  const seen = new Set(done.map(m => `${m.snapshot_id}\0${m.key}`));
  const drop = rows.filter(r => String(keep.get(r.group).id.id) !== String(r.id.id));
  const fresh = drop.filter(r => !seen.has(`${r.snapshot_id}\0${r.key}`));
  const members = fresh.map(r => ({ project_id: r.project_id, snapshot_id: r.snapshot_id, [key]: r.key, body: keep.get(r.group).id }));
  for (let i = 0; i < members.length; i += 5000) await q(db, `INSERT INTO ${table}_member $rows`, { rows: members.slice(i, i + 5000) });
  for (let i = 0; i < drop.length; i += 5000) {
    await q(db, `DELETE $ids`, { ids: drop.slice(i, i + 5000).map(r => r.id) });
    if (i % 100000 === 0) console.error(`${table} ${i}/${drop.length}`);
  }
  log.tables[table] = { rows_before: rows.length, kept: keep.size, membership_rows: members.length + seen.size };
  console.error(JSON.stringify({ table, ...log.tables[table] }));
}
writeFileSync(out, JSON.stringify(log, null, 1));
await Promise.race([db.close(), new Promise(r => setTimeout(r, 120_000))]);
clearInterval(keepAlive);
process.exit(0);
