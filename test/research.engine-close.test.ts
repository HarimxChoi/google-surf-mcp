import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ResearchStore } from '../src/research/store.js';

// Without the wait the engine stops the process, which fails this whole file.
it('closes the database after the queries that are on their way', async () => {
  for (let round = 0; round < 20; round++) {
    const store = new ResearchStore(join(tmpdir(), 'surf-engine-close'), 'mem://'), db = await store.open();
    const work = Array.from({ length: 20 }, () => db.query('SELECT * FROM project').collect());
    const closed = store.close(), results = await Promise.allSettled(work);
    await closed;
    expect(results.every(result => result.status === 'fulfilled' || /closed|connection/i.test(String(result.reason)))).toBe(true);
    await expect(db.query('SELECT * FROM project').collect()).rejects.toThrow();
  }
});
