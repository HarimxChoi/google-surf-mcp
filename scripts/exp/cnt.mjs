// Test copy only: counts retrieval items/vectors by family and document kinds that are lexical_active, per project.
import { keepAlive, openStore, q } from './db.mjs';
const db = await openStore(process.argv[2]);
const run = async (label, sql) => { const t = Date.now(); const r = await q(db, sql).catch(e => [String(e).slice(0, 200)]); console.log(label, Date.now() - t, 'ms', JSON.stringify(r[0]).slice(0, 1500)); };
await run('items', 'SELECT project_id, source_family, count() AS n FROM retrieval_item GROUP BY project_id, source_family');
await run('vectors', 'SELECT project_id, count() AS n FROM retrieval_vector GROUP BY project_id');
await run('exact', 'SELECT project_id, count() AS n FROM retrieval_exact GROUP BY project_id');
await run('pd', "SELECT project_id, state, count() AS n FROM project_document GROUP BY project_id, state");
await run('dockinds', 'SELECT kind, count() AS n FROM document GROUP BY kind');
await run('gen', 'SELECT * FROM retrieval_generation LIMIT 6');
clearInterval(keepAlive); process.exit(0);
