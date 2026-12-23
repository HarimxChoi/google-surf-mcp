import { copyFile } from 'node:fs/promises';
import { keepAlive, openStore, q } from './db.mjs';
const [src, dst] = process.argv.slice(2);
const db = await openStore(dst);
const [rows] = await q(db, 'SELECT projection_id, payload_file, project_ids, node_count FROM graph_projection');
for (const r of rows) {
  await copyFile(`${src}/graphs/${r.payload_file}`, `${dst}/graphs/${r.payload_file}`);
  console.log(r.projection_id, r.project_ids.join(','), r.node_count, r.payload_file);
}
await db.close();
clearInterval(keepAlive);
