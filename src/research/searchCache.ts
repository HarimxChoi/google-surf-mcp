import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';

const FORMAT = 1;

// Search indexes held in memory per project, with a copy on disk so that a restarted worker does not build them again.
// The caller decides whether a held value is current; this class loads each project once at a time and limits memory.
export class SearchCache<T extends object> {
  private readonly held = new Map<string, { value: T; bytes: number }>();
  private readonly loads = new Map<string, Promise<T | undefined>>();

  constructor(private readonly options: {
    kind: string; dir?: string; maxBytes: number; bytes: (value: T) => number;
    // What is written to disk, and back. Small projects are not written: building them is as fast as reading.
    save: (value: T) => unknown; restore: (saved: unknown) => T; minSavedBytes?: number;
  }) {}

  private file(key: string): string {
    return join(this.options.dir!, `${this.options.kind}-${createHash('sha256').update(key).digest('hex').slice(0, 24)}.bin`);
  }

  private async read(key: string): Promise<T | undefined> {
    if (!this.options.dir) return undefined;
    try {
      const saved = deserialize(await readFile(this.file(key))) as { format: number; key: string; value: unknown };
      return saved.format === FORMAT && saved.key === key ? this.options.restore(saved.value) : undefined;
    } catch { return undefined; }
  }

  private async write(key: string, value: T): Promise<void> {
    if (!this.options.dir || this.options.bytes(value) < (this.options.minSavedBytes ?? 1024 * 1024)) return;
    const path = this.file(key), partial = `${path}.${process.pid}.tmp`;
    try {
      await mkdir(this.options.dir, { recursive: true });
      await writeFile(partial, serialize({ format: FORMAT, key, value: this.options.save(value) }));
      await rename(partial, path);
    } catch { await rm(partial, { force: true }).catch(() => {}); }
  }

  // `refresh` gets the held or saved value and returns it unchanged when it is current. `save` asks for a new copy on disk.
  async get(key: string, refresh: (held: T | undefined) => Promise<{ value: T | undefined; save?: boolean }>): Promise<T | undefined> {
    const running = this.loads.get(key);
    if (running) await running.catch(() => undefined);
    const again = this.loads.get(key);
    if (again) return await again;
    const load = (async () => {
      const held = this.held.get(key)?.value ?? await this.read(key);
      const { value, save } = await refresh(held);
      this.held.delete(key);
      if (!value) return undefined;
      this.held.set(key, { value, bytes: this.options.bytes(value) });
      let total = [...this.held.values()].reduce((sum, entry) => sum + entry.bytes, 0);
      for (const [other, entry] of this.held) {
        if (total <= this.options.maxBytes || other === key) break;
        this.held.delete(other);
        total -= entry.bytes;
      }
      if (save) await this.write(key, value);
      return value;
    })();
    this.loads.set(key, load);
    try { return await load; } finally { if (this.loads.get(key) === load) this.loads.delete(key); }
  }

  get bytes(): number { return [...this.held.values()].reduce((sum, entry) => sum + entry.bytes, 0); }

  async drop(key: string): Promise<void> {
    this.held.delete(key);
    if (this.options.dir) await rm(this.file(key), { force: true }).catch(() => {});
  }
}

// Removes partial files a killed process left behind.
export async function cleanSearchCache(dir: string): Promise<void> {
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (name.endsWith('.tmp')) await rm(join(dir, name), { force: true }).catch(() => {});
  }
}
