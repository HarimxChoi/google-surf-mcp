// Members of a class and which others each uses. usage: node classmap.mjs <file> <class>
import ts from 'typescript'; import { readFileSync } from 'node:fs';
const [file, cls] = process.argv.slice(2), sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
const c = sf.statements.find(s => ts.isClassDeclaration(s) && s.name.text === cls), line = n => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
const out = c.members.map(m => { const uses = new Set(); (function walk(n) { if (ts.isPropertyAccessExpression(n) && n.expression.kind === ts.SyntaxKind.ThisKeyword) uses.add(n.name.text); ts.forEachChild(n, walk); })(m); return { name: m.name?.text ?? 'constructor', prop: ts.isPropertyDeclaration(m), lines: sf.getLineAndCharacterOfPosition(m.end).line - line(m) + 1, at: line(m), uses: [...uses] }; });
if (process.argv[4] === 'json') console.log(JSON.stringify(out)); else for (const m of out) console.log(`${m.at} ${m.name}${m.prop ? '*' : ''} ${m.lines} > ${m.uses.filter(u => !['store', 'options'].includes(u)).join(' ')}`);
