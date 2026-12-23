import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { autoCompactDue, autoCompactNotice, mayYield, readAutoCompact, writeAutoCompact } from '../src/research/autoCompact.js';
import { createSharedResearchService } from '../src/research/broker.js';
import { acquireOwner, currentOwner, releaseOwner, yieldRequestPath } from '../src/research/brokerOwner.js';
import { readCompactMarker, writeCompactMarker } from '../src/research/compactMarker.js';
import { compactStore, CompactStopped, completeSwap } from '../src/research/storeCompact.js';

vi.stubEnv('CI', '1');
const run = promisify(execFile), roots: string[] = [];
async function tempRoot(): Promise<string> { const root = await mkdtemp(join(tmpdir(), 'surf-auto-compact-')); roots.push(root); return root; }
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 }).catch(() => {}); });
const until = async (ready: () => unknown | Promise<unknown>, ms = 45_000): Promise<void> => {
  for (const end = Date.now() + ms; !await ready();) { if (Date.now() > end) throw new Error('waited too long'); await new Promise(done => setTimeout(done, 100)); }
};
// Uses build/, like the broker tests: run the build first.
const seed = async (root: string): Promise<void> => { await run(process.execPath, [resolve('test/fixtures/compact-phase.mjs'), 'seed', root], { timeout: 60_000 }); };
const connect = (root: string, options = {}) => createSharedResearchService({ enabled: true, root, vectorModel: '' },
  { idleMs: 200, autoCompact: true, autoCompactMinBytes: 1, autoCompactIdleMs: 1_000, ...options });
const quiet = (root: string) => until(async () => !await currentOwner(root));

describe('automatic compact', () => {
  it('is due for a large local store that was not compacted', async () => {
    const root = await tempRoot(), due = (extra = {}) => autoCompactDue({ root, autoCompactMinBytes: 1_000, ...extra });
    await mkdir(join(root, 'surreal', 'rocksdb'), { recursive: true });
    await writeFile(join(root, 'surreal', 'rocksdb', '1.sst'), 'x'.repeat(2_000));
    expect(await due({ autoCompact: false })).toBeUndefined();
    expect(await due({ fastSearch: false })).toBeUndefined();
    expect(await due({ endpoint: 'mem://' })).toBeUndefined();
    expect(await due({ autoCompactMinBytes: 5_000 })).toBeUndefined();
    expect(readAutoCompact(root)).toBeUndefined();
    expect(await due()).toBe(2_000);
    expect(autoCompactNotice(root)).toContain('SURF_RESEARCH_AUTO_COMPACT=false');
    expect(autoCompactNotice(root)).toBeUndefined();
    await writeAutoCompact(root, { status: 'blocked', reason: 'disk', bytes: 2_000 });
    expect(await due()).toBeUndefined();
    expect(autoCompactNotice(root)).toContain('disk');
    // It stays planned until a run has finished, also after many errors.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 25 * 60 * 60_000 });
    expect(await due()).toBe(2_000);
    await writeAutoCompact(root, { status: 'blocked', reason: 'disk', bytes: 2_000, errors: 20 });
    vi.setSystemTime(Date.now() + 6 * 24 * 60 * 60_000);
    expect(await due()).toBeUndefined();
    vi.setSystemTime(Date.now() + 2 * 24 * 60 * 60_000);
    expect(await due()).toBe(2_000);
    vi.useRealTimers();
    // Afterwards the store is left alone, also when the user put the old copy back.
    await writeAutoCompact(root, { status: 'done', bytes: 2_000, bytes_after: 1, old_store: 'x' });
    expect(await due()).toBeUndefined();
    await writeAutoCompact(root, { status: 'running' });
    expect(await due()).toBe(2_000);
    writeCompactMarker(root);
    expect(await due()).toBeUndefined();
    expect([0, 2, 3].map(yields => mayYield({ status: 'stopped', at: '', yields }))).toEqual([true, true, false]);
    expect(mayYield({ status: 'running', at: '' })).toBe(false);
  });

  it('leaves a store alone that was made by this version', async () => {
    const root = await tempRoot(), due = () => autoCompactDue({ root, autoCompactMinBytes: 1 });
    expect(await due()).toBeUndefined();
    await mkdir(join(root, 'surreal'), { recursive: true });
    await writeFile(join(root, 'surreal', '1.sst'), 'x'.repeat(2_000));
    expect(await due()).toBeUndefined();
    expect(autoCompactNotice(root)).toBeUndefined();
  });

  it('completes a swap that a power cut ended, at each of its steps', async () => {
    for (let done = 0; done <= 4; done++) {
      const root = await tempRoot(), work = join(root, 'compact-new'), old = join(root, 'before-compact-x');
      for (const [directory, text] of [[root, 'old'], [work, 'new']]) for (const name of ['graphs', 'surreal']) {
        await mkdir(join(directory, name), { recursive: true });
        await writeFile(join(directory, name, 'which'), text);
      }
      await mkdir(old);
      await writeFile(join(root, 'compact-swap.json'), JSON.stringify({ old }));
      const moves = ['graphs', 'surreal'].flatMap(name => [[join(root, name), join(old, name)], [join(work, name), join(root, name)]]);
      for (const [from, to] of moves.slice(0, done)) await rename(from, to);
      expect(await completeSwap(root)).toBe(true);
      for (const name of ['graphs', 'surreal']) {
        expect(await readFile(join(root, name, 'which'), 'utf8')).toBe('new');
        expect(await readFile(join(old, name, 'which'), 'utf8')).toBe('old');
      }
      expect(await completeSwap(root)).toBe(false);
    }
  });

  it('goes through to the end after a run that was cut off, without waiting', async () => {
    const root = await tempRoot();
    await seed(root);
    await mkdir(join(root, 'compact-new', 'surreal'), { recursive: true });
    await writeAutoCompact(root, { status: 'running', bytes: 1 });
    const service = connect(root, { autoCompactIdleMs: 600_000 });
    await service.listProjects();
    await service.close();
    await until(() => readAutoCompact(root)?.status === 'done');
    expect((await readdir(root)).filter(name => name.startsWith('compact-new'))).toEqual([]);
    // Nothing starts a second run, not even for the restored old store.
    const [old] = (await readdir(root)).filter(name => name.startsWith('before-compact-'));
    await quiet(root);
    await rename(join(root, 'surreal'), join(root, 'compacted'));
    await rename(join(root, old, 'surreal'), join(root, 'surreal'));
    const again = connect(root);
    await again.listProjects();
    await again.close();
    await quiet(root);
    await new Promise(done => setTimeout(done, 3_000));
    expect(await currentOwner(root)).toBeUndefined();
    expect(readCompactMarker(root)).toBeUndefined();
  }, 120_000);

  it('continues indexing the remaining projects after a restart', async () => {
    const root = await tempRoot();
    await seed(root);
    vi.stubEnv('SURF_RESEARCH_BROKER_CONFIG', Buffer.from(JSON.stringify({ enabled: true, root, vectorModel: '' })).toString('base64url'));
    await compactStore({ enabled: true, root }, { quick: true, stageCommand: [resolve('build/research/autoCompactProcess.js'), '--stage'] });
    vi.stubEnv('SURF_RESEARCH_BROKER_CONFIG', undefined);
    writeCompactMarker(root, { ...readCompactMarker(root)!, waiting: ['trees', 'gone'], tries: { trees: 1 } });
    const service = connect(root, { autoCompact: false });
    await service.listProjects();
    await until(() => !readCompactMarker(root)?.update_pending);
    expect((await service.searchBatch('trees', 'orchard february', [], 3)).results[0].title).toBe('pruning calendar');
    await service.close();
    await quiet(root);
  }, 120_000);

  it('compacts once the store is idle, answers afterwards, and indexes the projects', async () => {
    const root = await tempRoot();
    await seed(root);
    let service = connect(root);
    expect((await service.searchBatch('trees', 'calibration statistics', [], 3)).results[0].title).toContain('maple');
    await service.close();
    await until(() => readAutoCompact(root)?.status === 'done');
    expect((await readdir(root)).filter(name => name.startsWith('before-compact-'))).toHaveLength(1);
    expect((await readdir(root)).filter(name => name.startsWith('compact-new'))).toEqual([]);
    expect(readCompactMarker(root)).toMatchObject({ update_pending: true, waiting: expect.arrayContaining(['trees']) });
    service = connect(root);
    expect((await service.searchBatch('trees', 'calibration statistics', [], 3)).results[0].title).toContain('maple');
    await until(() => !readCompactMarker(root)?.update_pending);
    // The record whose index job had failed is found now.
    expect((await service.searchBatch('trees', 'orchard february', [], 3)).results[0].title).toBe('pruning calendar');
    await service.close();
    await quiet(root);
  }, 120_000);

  it('makes room for a request and leaves the store as it was', async () => {
    const root = await tempRoot(), stop = new AbortController();
    await seed(root);
    const working = compactStore({ enabled: true, root }, { quick: true, yields: true, signal: stop.signal, stageCommand: ['-e', 'setInterval(() => {}, 1000)'] });
    const watch = setInterval(() => { if (existsSync(yieldRequestPath(root))) stop.abort(); }, 100);
    const outcome = working.catch(error => error);
    await until(async () => (await currentOwner(root))?.task === 'compact');
    const service = connect(root, { autoCompact: false });
    expect((await service.searchBatch('trees', 'calibration statistics', [], 3)).results[0].title).toContain('maple');
    expect(await outcome).toBeInstanceOf(CompactStopped);
    clearInterval(watch);
    expect(readCompactMarker(root)).toBeUndefined();
    await service.close();
    await quiet(root);
  }, 120_000);

  it('takes over from an owner of before the last start of the computer', async () => {
    const root = await tempRoot(), held = await acquireOwner(root), file = join(held!.directory, 'owner.json');
    expect(await acquireOwner(root)).toBeUndefined();
    await writeFile(file, JSON.stringify({ ...held!.owner, started_at: '2020-01-01T00:00:00.000Z' }));
    expect(await currentOwner(root)).toBeUndefined();
    const next = await acquireOwner(root);
    expect(next).toBeDefined();
    await releaseOwner(next!.directory, next!.owner);
  });

  it('says why the store cannot be used while a run finishes', async () => {
    const root = await tempRoot(), held = await acquireOwner(root, { task: 'compact', yields: false });
    const service = connect(root);
    await expect(service.listProjects()).rejects.toThrow('being compacted');
    await service.close();
    await releaseOwner(held!.directory, held!.owner);
  }, 60_000);
});
