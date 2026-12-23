// Embedding speed of several processes side by side. usage: node embedpar.mjs <workers> <threads> <texts each>
import { fork } from 'node:child_process';
import { LocalEmbeddingModel, DEFAULT_RESEARCH_VECTOR_MODEL } from '../../build/research/dense.js';
const [w, t, n, child] = process.argv.slice(2).map(Number);
if (child) { const m = new LocalEmbeddingModel(DEFAULT_RESEARCH_VECTOR_MODEL, undefined, undefined, { threads: t }); await m.embedPassages(['warm']); process.send('ready'); process.once('message', async () => {
  for (let i = 0; i < n; i++) await m.embedPassages([`${child}-${i} ` + 'matrix attention quantization of the kernel latency and the calibration statistics '.repeat(38)]); process.send('done'); }); }
else { const kids = Array.from({ length: w }, (_, i) => fork(process.argv[1], [w, t, n, i + 1].map(String))); await Promise.all(kids.map(k => new Promise(r => k.once('message', r)))); const s = performance.now();
  await Promise.all(kids.map(k => new Promise(r => { k.once('message', r); k.send('go'); }))); console.log(`${w} x ${t} threads: ${(w * n / (performance.now() - s) * 1000).toFixed(1)} texts/s`); process.exit(0); }
