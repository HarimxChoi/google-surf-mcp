import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'; import { createHash } from 'node:crypto'; import { JSDOM, VirtualConsole } from 'jsdom'; import { Readability } from '@mozilla/readability'; import { fetchBrowserResource } from '../../build/extract.js';
const rows = JSON.parse(readFileSync(process.argv[2], 'utf8')), dir = './test-results/res/pages'; mkdirSync(dir, { recursive: true });
const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', accept: 'text/html,*/*' };
for (const r of rows) { if (r.s.e || r.b.e || !r.s.len) continue; const f = `${dir}/${createHash('md5').update(r.url).digest('hex')}.html`;
  if (!existsSync(f)) try { const x = await fetchBrowserResource(r.url, UA, 'GET'); if (x.status >= 300 && x.status < 400) { const y = await fetchBrowserResource(new URL(x.headers.location, r.url).href, UA, 'GET'); writeFileSync(f, Buffer.from(y.body)); } else writeFileSync(f, Buffer.from(x.body)); } catch (e) { console.log(r.url, String(e).slice(0, 80)); continue; }
  const html = readFileSync(f, 'utf8'), d = new JSDOM(html, { virtualConsole: new VirtualConsole(), url: r.url }).window.document, len = t => (t ?? '').replace(/\s+/g, ' ').trim().length;
  const w = d.createTreeWalker(d, 128); let com = 0; while (w.nextNode()) if (/<(?:table|tr|li|article|p)[\s>]/i.test(w.currentNode.data) && w.currentNode.data.length > 500) com++;
  const frag = d.querySelectorAll('include-fragment[src], turbo-frame[src]').length, busy = d.querySelectorAll('[aria-busy=true]').length;
  const empty = [...d.querySelectorAll('td, li, tbody')].filter(e => !e.textContent.trim() && !e.querySelector('img,svg,input')).length, cells = d.querySelectorAll('td, li, tbody').length;
  const skel = [...d.querySelectorAll('[class*=skeleton i], [class*=shimmer i]')].length, loading = (d.body.textContent.match(/\bloading(?:\.{2,3}|…)/gi) ?? []).length;
  d.querySelectorAll('script,style,noscript,template').forEach(e => e.remove()); const body = len(d.body.textContent), tables = [...d.querySelectorAll('table')].filter(t => t.rows.length >= 4).length;
  const a = new Readability(d).parse(), art = len(a?.textContent), inTables = a?.content ? [...new JSDOM(a.content).window.document.querySelectorAll('table')].filter(t => t.rows.length >= 4).length : 0;
  console.log(r.url.slice(8, 60).padEnd(53), `lost ${String(r.lost).padStart(3)} num ${String(r.lostNumbers).padStart(3)} gain ${String(r.gained).padStart(4)} | cover ${(art / Math.max(1, body)).toFixed(2)} body ${body} comments ${com} frag ${frag} busy ${busy} skel ${skel} loading ${loading} empty ${empty}/${cells} tables ${inTables}/${tables}`); }
process.exit(0);
