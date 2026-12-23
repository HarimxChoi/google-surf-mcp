import { ResearchService } from '../../build/research/service.js'; import { functionCards } from '../../build/research/functionCards.js';
const [root, p] = process.argv.slice(2); if (/google-surf-mcp[\\/]research/i.test(root)) throw new Error('no');
const service = new ResearchService({ enabled: true, root, openTimeoutMs: 300000 }); service.recoveredDirtyProjects = true; const store = service.maintenanceStore(); await store.open();
let t = Date.now(); const lap = n => { console.log(n, Date.now() - t, 'ms'); t = Date.now(); };
const { sources } = await store.listCodeSourceBodies(p); lap(`files ${sources.length} chars ${sources.reduce((a, f) => a + f.text.length, 0)} longest line ${sources.reduce((m, f) => { for (const l of f.text.split('\n')) if (l.length > m) m = l.length; return m; }, 0)}`);
const symbols = await store.listCodeSymbols(p); lap(`symbols ${symbols.length}`); const cards = functionCards(sources, symbols); lap(`cards ${cards.length} distinct ${new Set(cards.map(c => c.clone)).size}`); process.exit(0);
