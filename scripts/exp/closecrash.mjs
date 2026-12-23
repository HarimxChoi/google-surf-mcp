// Closes an in-memory database while queries are on their way. usage: node closecrash.mjs <rounds> [fixed]
import { ResearchStore } from '../../build/research/store.js'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
const rounds = +process.argv[2]; let rejected = 0, ok = 0; setInterval(() => {}, 1000);
for (let i = 0; i < rounds; i++) { const store = new ResearchStore(join(tmpdir(), 'surf-closecrash'), 'mem://'), db = await store.open();
  const work = Array.from({ length: 20 }, () => db.query('SELECT * FROM project').collect().then(() => { ok++; }, () => { rejected++; })); await Promise.resolve(); if (i % 2) await new Promise(r => setImmediate(r)); await store.close(); await Promise.allSettled(work); }
console.log('survived', rounds, 'rounds, answered', ok, 'rejected', rejected); process.exit(0);
