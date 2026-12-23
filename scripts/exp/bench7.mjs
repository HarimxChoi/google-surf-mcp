import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
for (const p of ['project-a', 'project-b', 'project-c']) {
  const out = { p: p.slice(0, 28) };
  for (const [k, w] of [['current', ''], ['indexed', 'WITH INDEX job_latest ']]) {
    const s = Date.now();
    const r = (await q(db, `SELECT * OMIT id FROM knowledge_job ${w}WHERE project_id = $p AND kind = 'graph_projection' ORDER BY updated_at DESC LIMIT 1`, { p }))[0];
    out[k] = `${Date.now() - s}ms ${r[0]?.job_id?.slice(0, 8)}`;
  }
  console.log(JSON.stringify(out));
}
clearInterval(keepAlive); process.exit(0);
