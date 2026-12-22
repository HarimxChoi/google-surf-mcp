import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ResearchService } from '../src/research/service.js';

it('reads the start of a body kept in chunks and leaves unknown ids out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'surf-blob-'));
  const service = new ResearchService({ enabled: true, root, endpoint: 'mem://', vectorModel: '' });
  try {
    const store = service.maintenanceStore(), body = Buffer.from('first words of a long body');
    await store.open();
    await store.putContentBlobChunks('blob-a', body.length, (async function* () { yield body; })());
    expect(await store.blobTexts(['blob-a', 'missing'], 11)).toEqual([expect.objectContaining({ blob_id: 'blob-a', text: 'first words' })]);
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});
