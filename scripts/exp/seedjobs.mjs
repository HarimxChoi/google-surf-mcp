// Seeds the compact fixture several times at once and lists the jobs each store ends up with.
import { execFile } from 'node:child_process'; import { mkdtemp, rm } from 'node:fs/promises'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { promisify } from 'node:util';
const run = promisify(execFile), n = +process.argv[2];
const dump = `import { ResearchService } from './build/research/service.js'; const t=setInterval(()=>{},1000); const s=new ResearchService({enabled:true,root:process.argv[1],fastSearch:false}); s.recoveredDirtyProjects=true; const db=await s.maintenanceStore().open(); const [r]=await db.query('SELECT kind, status, error, schema_version, created_at, updated_at, source_hash FROM knowledge_job ORDER BY created_at').collect(); console.log(JSON.stringify(r.filter(x => x.status !== 'done'))); process.exit(0)`;
await Promise.all(Array.from({ length: n }, async (_, i) => { const root = await mkdtemp(join(tmpdir(), 'surf-seedjobs-'));
  try { await run(process.execPath, ['test/fixtures/compact-phase.mjs', 'seed', root]); await run(process.execPath, ['test/fixtures/compact-phase.mjs', 'check', root], { maxBuffer: 64e6 });
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', dump, root]); console.log(i, JSON.parse(stdout.trim().split('\n').at(-1)).map(r => `${r.kind}/${r.status}/${(r.schema_version ?? '').slice(0, 18)}${r.error ? '/' + r.error.slice(0, 60) : ''}`).join(' | ')); }
  finally { await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } }));
