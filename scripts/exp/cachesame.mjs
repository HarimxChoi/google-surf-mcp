// Are the saved indexes of two folders the same? Row order of documents may differ. usage: cachesame.mjs <a> <b>
import { readdirSync, readFileSync } from 'node:fs'; import { deserialize } from 'node:v8'; import { isDeepStrictEqual } from 'node:util';
const [a, b] = process.argv.slice(2); const load = (d, f) => deserialize(readFileSync(`${d}/${f}`)); const names = d => readdirSync(d).filter(f => f.endsWith('.bin')).sort();
console.log('files', names(a).length, names(b).length);
for (const f of names(b)) { let x; try { x = load(a, f); } catch { console.log(f, 'only in b'); continue; } const y = load(b, f); console.log(f.slice(0, 22), isDeepStrictEqual(x, y) ? 'same' : `DIFFERENT ${Object.keys(y.value).filter(k => !isDeepStrictEqual(x.value[k], y.value[k]))}`); }
