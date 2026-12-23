// Started by the broker when a large store is not in use. Copies and cleans the store; the next broker indexes the projects.
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { autoCompactDue, desktopNotice, gigabytes, mayYield, readAutoCompact, writeAutoCompact } from './autoCompact.js';
import type { ResearchBrokerConfig } from './broker.js';
import { currentOwner, yieldRequestPath } from './brokerOwner.js';
import { embeddedStorageEnvironment } from './resources.js';
import { compactStore, CompactStopped, runCompactStage, StoreInUse } from './storeCompact.js';

const config = JSON.parse(Buffer.from(process.env.SURF_RESEARCH_BROKER_CONFIG!, 'base64url').toString('utf8')) as ResearchBrokerConfig;
if (config.storageEnvironment) Object.assign(process.env, embeddedStorageEnvironment(config.storageEnvironment));

if (process.argv.includes('--stage')) {
  const result = await runCompactStage(config, message => { process.stderr.write(`${message}\n`); }, true);
  process.stdout.write(JSON.stringify(result), () => process.exit(0));
} else {
  const root = config.root, parent = Number(process.env.SURF_PARENT_PID);
  // The engine keeps the files of the store until its process has ended.
  for (let n = 0; n < 100 && alive(parent); n++) await new Promise(done => setTimeout(done, 100));
  // A broker that starts meanwhile takes over and starts this process again when it stops.
  const before = readAutoCompact(root), yields = mayYield(before);
  while (yields && Date.now() < Number(process.env.SURF_COMPACT_NOT_BEFORE)) {
    if (await currentOwner(root)) process.exit(0);
    await new Promise(done => setTimeout(done, 500));
  }
  const bytes = await autoCompactDue(config);
  if (bytes === undefined) process.exit(0);
  const request = yieldRequestPath(root), stop = new AbortController();
  await rm(request, { force: true });
  const watch = yields ? setInterval(() => { if (existsSync(request)) stop.abort(); }, 200) : undefined;
  try {
    await writeAutoCompact(root, { status: 'running', bytes, yields: before?.yields, errors: before?.errors });
    const report = await compactStore(config, { quick: true, yields, signal: stop.signal, stageCommand: [fileURLToPath(import.meta.url), '--stage'] });
    await writeAutoCompact(root, { status: 'done', bytes, bytes_after: report.bytes_after, old_store: report.old_store });
    desktopNotice(`The project database was compacted from ${gigabytes(bytes)} to ${gigabytes(report.bytes_after)}. The old one is kept.`);
  } catch (error) {
    if (error instanceof CompactStopped) await writeAutoCompact(root, { status: 'stopped', bytes, yields: (before?.yields ?? 0) + 1, errors: before?.errors });
    // Another process was faster; it takes care of the store.
    else if (error instanceof StoreInUse) await writeAutoCompact(root, { ...before, status: 'planned', bytes });
    else {
      const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 300);
      await writeAutoCompact(root, { status: 'blocked', bytes, yields: before?.yields, errors: (before?.errors ?? 0) + 1, reason });
      desktopNotice(`The project database (${gigabytes(bytes)}) could not be compacted: ${reason}`);
    }
  } finally {
    clearInterval(watch);
    await rm(request, { force: true });
  }
  process.exit(0);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
