// Sends requests around the moment an unused worker stops. usage: node stoprace.mjs <build dir>
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join, resolve } from 'node:path'; import { pathToFileURL } from 'node:url';
const build = resolve(process.argv[2]), { createSharedResearchService } = await import(pathToFileURL(join(build, 'research/broker.js')).href); let ok = 0, slow = 0; const errors = {};
await Promise.all(Array.from({ length: 4 }, async (_, k) => { const s = createSharedResearchService({ enabled: true, root: mkdtempSync(join(tmpdir(), 'surf-stoprace-')), vectorModel: '', endpoint: 'mem://' }, { idleMs: 100, processPath: join(build, 'research/brokerProcess.js') });
  for (let i = 0; i < 60; i++) { const t = Date.now(); try { await (i % 3 ? s.listProjects() : s.createProject('P' + i, `p${k}-${i}`)); ok++; } catch (e) { errors[e.message.slice(0, 60)] = (errors[e.message.slice(0, 60)] ?? 0) + 1; } slow = Math.max(slow, Date.now() - t); await new Promise(r => setTimeout(r, 85 + (i * 7 + k * 2) % 90)); } await s.close(); }));
console.log(ok, 'answered', JSON.stringify(errors), 'slowest', slow, 'ms'); process.exit(0);
