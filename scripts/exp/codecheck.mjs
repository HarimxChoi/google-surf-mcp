// Test copies only: count and content hash of the code rows that are left. usage: node codecheck.mjs <store copy>
import { createHash } from 'node:crypto'; import { ResearchStore } from '../../build/research/store.js';
const root = process.argv[2]; if (/google-surf-mcp[\\/]research/.test(root)) throw new Error('refusing the live store');
setInterval(() => {}, 1000);
const db = await new ResearchStore(root, undefined, Infinity, undefined, undefined, undefined, 60_000).open();
for (const t of ['code_symbol', 'code_relation']) { const rows = (await db.query(`SELECT * FROM ${t}`).collect())[0].map(r => JSON.stringify(r)).sort(); console.log(t, rows.length, createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 16)); }
process.exit(0);
