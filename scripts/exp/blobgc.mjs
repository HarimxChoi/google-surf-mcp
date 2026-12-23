// Reopens a store with blob compression and forced blob GC, then compacts so existing blobs are rewritten.
// usage: SURREAL_ROCKSDB_BLOB_COMPRESSION_TYPE=zstd node blobgc.mjs <store-root>
import { keepAlive, openStore, q } from './db.mjs';

process.env.SURREAL_ROCKSDB_ENABLE_BLOB_GC ??= 'true';
process.env.SURREAL_ROCKSDB_BLOB_GC_AGE_CUTOFF ??= '1.0';
process.env.SURREAL_ROCKSDB_BLOB_GC_FORCE_THRESHOLD ??= '0.0';
const [root] = process.argv.slice(2);
const db = await openStore(root);
const started = Date.now();
await q(db, 'ALTER SYSTEM COMPACT');
console.error(`compact ${Date.now() - started} ms`);
await db.close();
clearInterval(keepAlive);
