import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

// Finished jobs repeat nearly the same long source list. The archive stores every distinct id once and each list as
// [first, length] runs over that table, so order and repeats are kept exactly.
export class JobSourceArchive {
  private readonly ids: string[] = [];
  private readonly index = new Map<string, number>();
  private readonly jobs: Record<string, number[]> = {};

  add(jobId: string, sources: string[]): void {
    const runs: number[] = [];
    for (const source of sources) {
      let at = this.index.get(source);
      if (at === undefined) { at = this.ids.length; this.ids.push(source); this.index.set(source, at); }
      if (runs.length && runs[runs.length - 2] + runs[runs.length - 1] === at) runs[runs.length - 1]++;
      else runs.push(at, 1);
    }
    this.jobs[jobId] = runs;
  }

  async write(root: string, name: string): Promise<number> {
    const directory = resolve(root, 'archive'), path = resolve(directory, name);
    await mkdir(directory, { recursive: true });
    const lines = [JSON.stringify(this.ids), ...Object.entries(this.jobs).map(entry => JSON.stringify(entry))];
    const packed = gzipSync(Buffer.from(lines.join('\n')));
    await writeFile(`${path}.tmp`, packed);
    await rename(`${path}.tmp`, path);
    return packed.length;
  }
}

export type ArchivedJobSources = (jobId: string) => string[] | undefined;

export async function readJobSourceArchive(root: string, name: string): Promise<ArchivedJobSources> {
  const [first, ...rest] = gunzipSync(await readFile(resolve(root, 'archive', name))).toString('utf8').split('\n');
  const ids = JSON.parse(first) as string[];
  const jobs = new Map(rest.map(line => JSON.parse(line) as [string, number[]]));
  return jobId => {
    const runs = jobs.get(jobId);
    if (!runs) return undefined;
    const out: string[] = [];
    for (let i = 0; i < runs.length; i += 2) for (let n = 0; n < runs[i + 1]; n++) out.push(ids[runs[i] + n]);
    return out;
  };
}
