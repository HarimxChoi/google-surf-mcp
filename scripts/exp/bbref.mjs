import { JSDOM, VirtualConsole } from 'jsdom'; import { fetchBrowserResource } from '../../build/extract.js';
for (const url of process.argv.slice(2)) { const r = await fetchBrowserResource(url, {}, 'GET'), html = Buffer.from(r.body).toString('utf8'), d = new JSDOM(html, { virtualConsole: new VirtualConsole() }).window.document;
  const w = d.createTreeWalker(d, 128); let c = 0, big = 0; while (w.nextNode()) { const t = w.currentNode.data; if (/<table|<article|<li|<p[ >]/i.test(t) && t.length > 500) { c++; big += t.length; } }
  const tables = [...d.querySelectorAll('table')], main = d.querySelector('main, article, [role=main]') ?? d.body;
  console.log(url.slice(8, 70), 'html', html.length, 'text', (main.textContent ?? '').replace(/\s+/g, ' ').length, 'hidden markup comments', c, big, 'tables', tables.length, 'empty tables', tables.filter(t => t.querySelectorAll('td').length === 0 || ![...t.querySelectorAll('td')].some(x => x.textContent.trim())).length, 'busy', d.querySelectorAll('[aria-busy=true],[class*=skeleton i],[class*=loading i],[class*=spinner i],[class*=placeholder i]').length, 'scripts', d.scripts.length); }
process.exit(0);
