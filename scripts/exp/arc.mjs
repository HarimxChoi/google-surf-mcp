// Item ARC: moves bulky values of finished knowledge jobs (mode=job) or of non-current catalog revisions
// (mode=rev) into a zstd file next to the store. Rows stay; rev mode keeps every field the graph projection reads.
// usage: node arc.mjs <store-root> <job|rev> <out.json>
import { mkdirSync, writeFileSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import { keepAlive, openStore, q } from './db.mjs';

const [root, mode, out] = process.argv.slice(2);
const db = await openStore(root);
const lines = [];
const log = { root, mode };
if (mode === 'job') {
  const [jobs] = await q(db, "SELECT id, job_id, affected_source_ids FROM knowledge_job WHERE status IN ['done', 'failed', 'cancelled']");
  for (const job of jobs) {
    const n = job.affected_source_ids?.length ?? 0;
    if (!n) continue;
    lines.push(JSON.stringify({ job_id: job.job_id, affected_source_ids: job.affected_source_ids }));
    await q(db, 'UPDATE $id MERGE { affected_source_ids: [], affected_source_count: $n, sources_archived: true }', { id: job.id, n });
  }
  log.jobs_archived = lines.length;
} else {
  const LABEL = ['title', 'name', 'metric', 'label'];
  const SCOPE = ['namespace', 'sport', 'folder', 'model_id'];
  const REFS = ['plan_revision_id', 'plan_id', 'task_id', 'task_ids', 'method_revision_id', 'method_id', 'experiment_id',
    'attempt_id', 'arm_id', 'parent_arm_id', 'control_arm_id', 'parent_ids', 'model_id', 'feature_ids',
    'training_period_id', 'evaluation_policy_id', 'checkpoint_id'];
  const [rows] = await q(db, `SELECT id, revision_id, fields FROM catalog_revision
    WHERE revision_id NOT IN (SELECT VALUE current_revision_id FROM catalog_asset)`);
  let movedBytes = 0;
  for (const row of rows) {
    const fields = row.fields ?? {};
    const summaryKeys = Object.entries(fields).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
      .slice(0, 12).map(([k]) => k);
    const keepKeys = new Set([...summaryKeys, ...LABEL, ...SCOPE, ...REFS]);
    const kept = {}; const moved = {};
    for (const [k, v] of Object.entries(fields)) (keepKeys.has(k) ? kept : moved)[k] = v;
    if (!Object.keys(moved).length) continue;
    const line = JSON.stringify({ revision_id: row.revision_id, fields: moved });
    movedBytes += line.length;
    lines.push(line);
    await q(db, 'UPDATE $id MERGE { fields: $kept, fields_archived: true }', { id: row.id, kept });
  }
  log.revisions_checked = rows.length;
  log.revisions_archived = lines.length;
  log.moved_json_bytes = movedBytes;
}
mkdirSync(`${root}/archive`, { recursive: true });
const file = `${root}/archive/${mode === 'job' ? 'knowledge_job_sources' : 'catalog_revision_fields'}.jsonl.zst`;
const packed = zstdCompressSync(Buffer.from(lines.join('\n')));
writeFileSync(file, packed);
log.archive_file = file;
log.archive_bytes = packed.length;
writeFileSync(out, JSON.stringify(log, null, 1));
console.error(JSON.stringify(log));
await Promise.race([db.close(), new Promise(r => setTimeout(r, 120_000))]);
clearInterval(keepAlive);
process.exit(0);
