import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { ResearchService } from '../../build/research/service.js'; setInterval(() => {}, 1000);
const root = mkdtempSync(join(tmpdir(), 'surf-small-')), src = mkdtempSync(join(tmpdir(), 'surf-smallsrc-')); mkdirSync(join(src, 'src')); writeFileSync(join(src, 'src', 'probe.ts'), 'export const smoke_index_token = 1;');
const s = new ResearchService({ enabled: true, root }); await s.createProject('Smoke', 'smoke');
const r = await s.indexProject?.({ project_id: 'smoke', roots: [{ label: 'repo', path: src }] }).catch(e => String(e)); console.log(JSON.stringify(r)?.slice(0, 300)); if (process.argv[2] === 'wait') await s.waitForIdle();
const p = await s.store.getProject('smoke'); console.log(p.active_code_snapshot_id, p.function_cards_snapshot_id); console.log(JSON.stringify(await s.store.listFunctionCards('smoke')));
console.log((await s.store.searchFunctionCards('smoke', [['smoke_index_token']], 5)).map(h => h.title)); console.log((await s.searchBatch('smoke', 'smoke_index_token', ['probe.ts', 'smoke code source'], 5)).results.map(h => [h.title, h.source_family])); process.exit(0);
