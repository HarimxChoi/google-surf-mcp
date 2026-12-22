import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { researchBrokerDirectory } from './broker.js';

// One process at a time may own the embedded store: the broker, or the compact command.
export interface OwnerRecord {
  owner_id: string;
  pid: number;
  started_at: string;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function acquireOwner(root: string): Promise<{ owner: OwnerRecord; directory: string } | undefined> {
  const brokerDirectory = researchBrokerDirectory(root);
  const directory = resolve(brokerDirectory, 'owner');
  await mkdir(brokerDirectory, { recursive: true });
  for (let attempt = 0; attempt < 4; attempt++) {
    const owner: OwnerRecord = { owner_id: randomUUID(), pid: process.pid, started_at: new Date().toISOString() };
    const candidate = `${directory}.candidate-${owner.owner_id}`;
    try {
      await mkdir(candidate);
      await writeFile(resolve(candidate, 'owner.json'), JSON.stringify(owner), { encoding: 'utf8', mode: 0o600 });
      try {
        await rename(candidate, directory);
        return { owner, directory };
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      await rm(candidate, { recursive: true, force: true }).catch(() => {});
    }
    try {
      const current = JSON.parse(await readFile(resolve(directory, 'owner.json'), 'utf8')) as OwnerRecord;
      if (Number.isInteger(current.pid) && processAlive(current.pid)) return undefined;
    } catch {}
    const stale = `${directory}.stale-${randomUUID()}`;
    try {
      await rename(directory, stale);
      await rm(stale, { recursive: true, force: true });
    } catch {}
  }
  return undefined;
}

export async function releaseOwner(directory: string, owner: OwnerRecord): Promise<void> {
  try {
    const current = JSON.parse(await readFile(resolve(directory, 'owner.json'), 'utf8')) as OwnerRecord;
    if (current.owner_id === owner.owner_id) await rm(directory, { recursive: true, force: true });
  } catch {}
}
