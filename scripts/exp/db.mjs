import { resolve } from 'node:path';
import { Surreal } from 'surrealdb';
import { createNodeEngines } from '@surrealdb/node';

export const WQ = ['project-a', 'project-c', 'project-b', 'project-b2', 'project-g'];

// The native engine does not keep the event loop alive on its own.
export const keepAlive = setInterval(() => {}, 60_000);

export async function openStore(root) {
  for (const [k, v] of Object.entries({
    SURREAL_HNSW_CACHE_SIZE: String(128 * 1024 * 1024),
    SURREAL_ROCKSDB_BLOCK_CACHE_SIZE: String(512 * 1024 * 1024),
    SURREAL_ROCKSDB_WRITE_BUFFER_SIZE: String(32 * 1024 * 1024),
    SURREAL_ROCKSDB_MAX_WRITE_BUFFER_NUMBER: '2',
    SURREAL_ROCKSDB_THREAD_COUNT: '2',
    SURREAL_ROCKSDB_JOBS_COUNT: '2',
  })) process.env[k] ??= v;
  const db = new Surreal({ engines: createNodeEngines() });
  const path = resolve(root, 'surreal', 'rocksdb').replace(/\\/g, '/');
  await db.connect(`rocksdb:${path}`, { namespace: 'google_surf', database: 'research' });
  return db;
}

export async function q(db, sql, vars) {
  return await db.query(sql, vars).collect();
}
