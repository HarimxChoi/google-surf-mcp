import { ResearchService } from '../../build/research/service.js'; const root = process.argv[2]; if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no'); setInterval(() => {}, 1000);
const s = new ResearchService({ enabled: true, root, openTimeoutMs: 300000 }); s.recoveredDirtyProjects = true; const db = await s.maintenanceStore().open();
const [info] = await db.query('INFO FOR DB').collect(); console.log(Object.keys(info.tables).filter(t => /search|query|event|session/.test(t)).join(' '));
const [one] = await db.query('SELECT * FROM search_event LIMIT 1').collect(); console.log(Object.keys(one[0] ?? {}).join(' '));
const [rows] = await db.query('SELECT query, tool, created_at FROM search_event').collect(); const q = [...new Set(rows.filter(r => !/extract/.test(r.tool ?? '')).map(r => r.query).filter(Boolean))], words = q.map(x => x.trim().split(/\s+/).length).sort((a, b) => a - b), at = p => words[Math.floor(words.length * p)];
console.log('events', rows.length, 'distinct', q.length, 'words p10/50/90/max', at(.1), at(.5), at(.9), words.at(-1)); const n = re => q.filter(x => re.test(x)).length;
console.log('site:', n(/site:/), 'quotes', n(/"/), 'OR', n(/\bOR\b/), 'question mark', n(/\?/), '>12 words', q.filter(x => x.trim().split(/\s+/).length > 12).length, 'two or more operators', q.filter(x => (x.match(/site:|\bOR\b|"[^"]+"|intitle:|filetype:/g) ?? []).length >= 2).length);
let seed = 7; for (let i = 0; i < 36; i++) { seed = (seed * 1103515245 + 12345) % 2147483648; console.log('-', q[seed % q.length].slice(0, 190)); } process.exit(0);
