// Item SYM: removes code_symbol and code_relation rows outside each project's active code snapshot
// (same rule as ResearchStore.pruneCodeStructure, the only readers ask for the active snapshot).
// usage: node sym_prune.mjs <store-root> <out.json>
import { writeFileSync } from 'node:fs';
import { keepAlive, openStore, q } from './db.mjs';

const [root, out] = process.argv.slice(2);
const db = await openStore(root);
const [projects] = await q(db, 'SELECT record::id(id) AS id, active_code_snapshot_id, active_source_snapshot_id FROM project');
const log = { root, projects: [] };
for (const p of projects) {
  const active = p.active_code_snapshot_id ?? p.active_source_snapshot_id;
  const entry = { project_id: p.id, active, deleted: {} };
  for (const table of ['code_relation', 'code_symbol']) {
    let deleted = 0;
    if (active) {
      while (true) {
        const [ids] = await q(db, `SELECT VALUE id FROM ${table} WHERE project_id = $p AND snapshot_id != $s LIMIT 5000`, { p: p.id, s: active });
        if (!ids.length) break;
        await q(db, `DELETE ${table} WHERE id IN $ids`, { ids });
        deleted += ids.length;
      }
    }
    entry.deleted[table] = deleted;
  }
  log.projects.push(entry);
  console.log(JSON.stringify(entry));
}
writeFileSync(out, JSON.stringify(log, null, 1));
await Promise.race([db.close(), new Promise(r => setTimeout(r, 120_000))]);
clearInterval(keepAlive);
process.exit(0);
