import { openStore, q, keepAlive } from './db.mjs';
const db = await openStore(process.argv[2]);
const [rows] = await q(db, "SELECT text FROM graph_search_node WHERE string::contains(text, 'def eora_compute_lora') AND string::contains(text, 'gptqmodel/eora/eora.py')");
const t = rows[0]?.text ?? '';
const words = ['low-rank', 'lora', 'compensation', 'quantization', 'error', 'eigendecomposition', 'eigh', 'calibration', 'scaling', 'svd', 'matrix'];
console.log('chars', t.length, 'lines', t.split('\n').length);
console.log(words.map(w => `${w}:${(t.toLowerCase().match(new RegExp(w.replace('-', '.'), 'g')) ?? []).length}`).join(' '));
console.log(t.split('\n').slice(0, 30).join('\n').slice(0, 1500));
clearInterval(keepAlive); process.exit(0);
