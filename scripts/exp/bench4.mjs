// Test copy only: compares project-filtered kNN with unfiltered kNN plus a JS project filter.
import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
const EF = Number(process.argv[3] ?? 40);
const projects = ['project-a', 'project-b', 'project-c'];
for (const P of projects) {
  const [samples] = await q(db, `SELECT embedding FROM retrieval_vector WHERE project_id = $p LIMIT 400`, { p: P });
  let tf = 0, tu = 0, same = 0, total = 0;
  for (const { embedding } of samples.filter((_, i) => i % 100 === 7)) {
    const e = embedding.map((v, i) => v + 0.02 * Math.sin(i));
    let s = Date.now();
    const [f] = await q(db, `SELECT item_id, vector::distance::knn() AS d FROM retrieval_vector WHERE project_id = $p AND embedding <|80, ${EF}|> $e ORDER BY d ASC, item_id ASC LIMIT 80`, { p: P, e });
    tf += Date.now() - s; s = Date.now();
    const [u] = await q(db, `SELECT item_id, project_id, vector::distance::knn() AS d FROM retrieval_vector WHERE embedding <|400, ${EF * 2}|> $e ORDER BY d ASC, item_id ASC LIMIT 400`, { e });
    tu += Date.now() - s;
    const uf = u.filter(r => r.project_id === P).slice(0, 20).map(r => r.item_id), ff = f.slice(0, 20).map(r => r.item_id);
    same += ff.filter(x => uf.includes(x)).length; total += ff.length;
    if (uf.length < 20) console.log('short', P, uf.length);
  }
  console.log(JSON.stringify({ P, filtered_ms: tf, unfiltered_ms: tu, top20_overlap: `${same}/${total}` }));
}
clearInterval(keepAlive); process.exit(0);
