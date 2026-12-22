import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ResearchService } from '../src/research/service.js';

it('finds a stored fact and every old code row behind many others', async () => {
  const root = await mkdtemp(join(tmpdir(), 'surf-limit-'));
  const service = new ResearchService({ enabled: true, root, endpoint: 'mem://', vectorModel: '' });
  try {
    await service.createProject('P', 'p');
    const store = service.maintenanceStore(), db = await store.open();
    await db.query(`FOR $i IN 0..40 { CREATE assertion SET project_id = 'p', subject = 's', predicate = 'uses', object = <string>$i, value = NONE, status = 'confirmed', assertion_id = <string>$i };
      FOR $i IN 0..3000 { CREATE type::record('code_symbol', $i) SET project_id = 'p', snapshot_id = IF $i < 2900 { 'new' } ELSE { 'old' } };`).collect();
    for (const object of ['0', '17', '39']) {
      expect((await store.findAssertion({ projectId: 'p', subject: 's', predicate: 'uses', object }))?.object).toBe(object);
    }
    expect(await store.pruneCodeStructure('p', 'new')).toBe(true);
    const [left] = await db.query<[Array<{ snapshot_id: string; n: number }>]>('SELECT snapshot_id, count() AS n FROM code_symbol GROUP BY snapshot_id').collect();
    expect(left).toEqual([{ snapshot_id: 'new', n: 2900 }]);
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});
