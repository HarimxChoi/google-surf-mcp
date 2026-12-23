import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { KnowledgeJobRecord } from './contracts.js';

export const MAX_STALLED_ATTEMPTS = 5;
const TRANSIENT = /exceeded the timeout|timed? ?out|conflict|resource busy|can be retried|ENOSPC|EBUSY|EMFILE/i;

export function retryAt(job: Pick<KnowledgeJobRecord, 'stalled_attempts'>, error: string, now = Date.now(), random = Math.random()): string | undefined {
  const attempt = Math.max(1, job.stalled_attempts ?? 1);
  if (attempt >= MAX_STALLED_ATTEMPTS || !TRANSIENT.test(error)) return undefined;
  return new Date(now + Math.min(300, attempt ** 4) * (0.9 + random * 0.2) * 1_000).toISOString();
}

export interface JobHealth {
  observed_at: string;
  queued: number;
  running: number;
  retrying: number;
  failed: number;
  oldest_unfinished_at?: string;
}

const file = (root: string) => join(root, 'job-health.json');

// Written by the process that owns the database, so `doctor` can show the counts without opening it.
export async function writeJobHealth(root: string, health: JobHealth): Promise<void> {
  const partial = `${file(root)}.${process.pid}.partial`;
  await writeFile(partial, JSON.stringify(health));
  await rename(partial, file(root));
}

export function readJobHealth(root: string): JobHealth | undefined {
  try {
    return JSON.parse(readFileSync(file(root), 'utf8')) as JobHealth;
  } catch {
    return undefined;
  }
}
