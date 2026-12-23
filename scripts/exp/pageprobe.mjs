// Test copies only: time per page for different ways to read a table in key order. usage: node pageprobe.mjs <store copy>
import { BoundExcluded, BoundIncluded, RecordIdRange } from 'surrealdb'; import { ResearchStore } from '../../build/research/store.js';
const root = process.argv[2]; if (/google-surf-mcp[\\/]research/.test(root)) throw new Error('refusing the live store');
setInterval(() => {}, 1000); const db = await new ResearchStore(root, undefined, Infinity, undefined, undefined, undefined, 90_000).open(), q = async (x, v) => (await db.query(x, v).collect())[0];
const time = async (label, f) => { const t = Date.now(), r = await f(); console.log(label, r?.length ?? JSON.stringify(r), Date.now() - t, 'ms'); return r; };
for (const t of ['knowledge_job', 'retrieval_exact']) {
  const ids = await time(`${t} list ids`, () => q(`SELECT VALUE id FROM ${t}`)); await time(`${t} list ids again`, () => q(`SELECT VALUE id FROM ${t}`));
  const n = t === 'knowledge_job' ? 50 : 1000, at = ids[2000], end = ids[2000 + n], range = new RecordIdRange(t, new BoundExcluded(at.id), undefined);
  await time(`${t} open range as parameter, limit`, () => q(`SELECT * FROM $range LIMIT ${n}`, { range }));
  await time(`${t} open range as text, limit`, () => q(`SELECT * FROM ${range} LIMIT ${n}`));
  await time(`${t} closed range as parameter`, () => q('SELECT * FROM $range', { range: new RecordIdRange(t, new BoundExcluded(at.id), new BoundIncluded(end.id)) }));
  await time(`${t} by ids`, () => q('SELECT * FROM $ids', { ids: ids.slice(4000, 4000 + n) }));
}
process.exit(0);
