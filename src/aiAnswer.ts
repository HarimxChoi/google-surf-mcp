import type { Page, Request } from 'playwright';
import { GoogleLinks, isGoogleLink } from './googleLinks.js';
import type { SearchResult } from './types.js';

// Google's own answer above the results ("AI Overview"), with the pages it names. In `text`, [n] stands for the n-th source.
export interface AiAnswer {
  text: string;
  sources: Array<{ title: string; url: string }>;
  // Not finished in time, or shortened for the reply.
  partial?: true;
}

const BOX = '[data-aioc], [data-dvz-sf="aio"]';
const REQUEST = /^https:\/\/www\.google\.com\/async\/folsrch\b/;
const WAIT_MS = 4_500, RENDER_MS = 1_000, POLL_MS = 250, SETTLED_POLLS = 5;
const MAX_CAPTURED_CHARS = 6_000, MAX_SOURCES = 10;

// The answer arrives in a request of its own after the results. A page that never sends it, such as a `site:` search, needs no waiting.
const requests = new WeakMap<Page, { sent: boolean; endedAt?: number }>();
export function expectAiAnswer(page: Page): void {
  if (!requests.has(page)) {
    page.on('request', request => { if (REQUEST.test(request.url())) requests.set(page, { sent: true }); });
    const ended = (request: Request) => { if (REQUEST.test(request.url())) requests.set(page, { sent: true, endedAt: Date.now() }); };
    page.on('requestfinished', ended);
    page.on('requestfailed', ended);
  }
  requests.set(page, { sent: false });
}

interface PageAnswer { text: string; links: Array<{ title: string; url: string }> }

// Runs in the page after the results were read, and changes it. It relies on roles, tags and data attributes, because class names change often.
function readInBrowser(boxSelector: string): PageAnswer | undefined {
  const box = document.querySelector(boxSelector), main = box?.querySelector<HTMLElement>('[data-container-id="main-col"]');
  if (!box || !main) return undefined;
  const links: PageAnswer['links'] = [];
  const numberOf = (anchor: HTMLAnchorElement): number => {
    const known = links.findIndex(link => link.url === anchor.href);
    if (known >= 0) return known + 1;
    const title = (anchor.getAttribute('aria-label') || anchor.textContent || '').trim();
    return title ? links.push({ title, url: anchor.href }) : 0;
  };
  for (const anchor of box.querySelectorAll<HTMLAnchorElement>('[data-src-id] a[href]')) if (!main.contains(anchor)) numberOf(anchor);
  // The mark behind a sentence names one source and opens the others on click.
  for (const button of [...main.querySelectorAll('[data-icl-uuid]')]) {
    const mark = button.closest('[data-suuid]') ?? button, anchor = mark.querySelector<HTMLAnchorElement>('a[href]');
    const number = anchor ? numberOf(anchor) : 0;
    mark.replaceWith(number ? ` [${number}]` : '');
  }
  main.querySelector('a[href*="p=ai_overviews"]')?.closest('div')?.remove();
  for (const hidden of main.querySelectorAll('[data-skip-highlighting], [data-ignore-copy], button, script, style, svg')) hidden.remove();
  for (const table of main.querySelectorAll('table')) {
    const rows = document.createElement('div');
    rows.style.whiteSpace = 'pre';
    rows.textContent = [...table.rows].map(row => [...row.cells].map(cell => cell.innerText.replace(/\s+/g, ' ').trim()).join(' | ')).join('\n');
    table.replaceWith(rows);
  }
  for (const code of main.querySelectorAll('pre')) { code.prepend('```\n'); code.append('\n```'); }
  for (const heading of main.querySelectorAll('[role="heading"], h1, h2, h3, h4')) heading.prepend('## ');
  for (const item of main.querySelectorAll('li')) {
    let depth = 0;
    for (let parent = item.parentElement; parent && parent !== main; parent = parent.parentElement) if (parent.matches('li')) depth++;
    const list = item.parentElement?.closest('ol, ul');
    const position = list?.matches('ol') ? `${[...list.querySelectorAll('li')].filter(other => other.parentElement?.closest('ol, ul') === list).indexOf(item) + 1}. ` : '- ';
    // Normal spaces at the start of a line are dropped when the page is read as text.
    item.prepend(`${'\u00a0\u00a0'.repeat(depth)}${position}`);
  }
  return { text: main.innerText, links };
}

function progressInBrowser(boxSelector: string): { chars: number; sources: number } | undefined {
  const box = document.querySelector(boxSelector);
  return box ? { chars: box.querySelector<HTMLElement>('[data-container-id="main-col"]')?.innerText.trim().length ?? 0, sources: box.querySelectorAll('[data-src-id] a[href]').length } : undefined;
}

export const tidyAnswer = (text: string): string => text.replace(/[\u2060\u200b]/g, '').replace(/\u00a0/g, ' ').replace(/[ \t]+$/gm, '')
  .replace(/^([ ]*(?:-|\d+\.|##))\s*\n+/gm, '$1 ').replace(/ +(\[\d+\])/g, ' $1').replace(/\n([.,;:]\s)/g, '$1').replace(/\n{2,}/g, '\n').trim();

// Keeps whole lines, and only the sources that the kept text names, numbered from 1.
export function fitAiAnswer(answer: AiAnswer, maxChars: number): AiAnswer {
  let text = answer.text;
  if (text.length > maxChars) {
    const end = Math.max(text.lastIndexOf('\n', maxChars), 0);
    text = end >= maxChars / 3 ? text.slice(0, end) : `${text.slice(0, maxChars).replace(/\s\S*$/, '')} …`;
    if ((text.match(/^```/gm)?.length ?? 0) % 2) text = text.slice(0, text.lastIndexOf('```')).trimEnd() || text;
    // A heading without its text says nothing.
    text = text.replace(/\n## [^\n]*$/, '').trimEnd();
  }
  const cited = [...new Set([...text.matchAll(/ \[(\d+)\]/g)].map(match => Number(match[1])))].filter(number => answer.sources[number - 1]);
  const order = cited.length ? cited : answer.sources.slice(0, 3).map((_, index) => index + 1);
  text = text.replace(/ \[(\d+)\]/g, (_, number) => order.includes(Number(number)) ? ` [${order.indexOf(Number(number)) + 1}]` : '');
  return { text, sources: order.map(number => answer.sources[number - 1]), ...(answer.partial || text.length < answer.text.length ? { partial: true as const } : {}) };
}

// Replaces Google's redirect links by the addresses of the pages, as far as Google gives them. A source that leads nowhere is left out with its marks.
export async function completeAiAnswer(raw: { text: string; links: PageAnswer['links']; partial?: boolean }, links = new GoogleLinks(), results: SearchResult[] = []): Promise<AiAnswer | undefined> {
  const text = tidyAnswer(raw.text);
  if (!text) return undefined;
  const draft = fitAiAnswer({ text, sources: raw.links, ...(raw.partial ? { partial: true as const } : {}) }, MAX_CAPTURED_CHARS);
  const urls: Array<string | undefined> = [];
  for (const source of draft.sources.slice(0, MAX_SOURCES)) {
    const found = results.find(row => row.title === source.title && !isGoogleLink(row.url));
    urls.push((found ?? await links.address(source.url)).url?.replace(/#:~:text=.*$/, ''));
  }
  const known = new Map<string, number>(), numbers = new Map<number, number>(), sources: AiAnswer['sources'] = [];
  urls.forEach((url, index) => {
    if (!url) return;
    if (!known.has(url)) known.set(url, sources.push({ title: draft.sources[index].title.slice(0, 160), url }));
    numbers.set(index + 1, known.get(url)!);
  });
  return { ...draft, sources, text: draft.text.replace(/ \[(\d+)\]/g, (_, number) => numbers.has(Number(number)) ? ` [${numbers.get(Number(number))}]` : '').replace(/( \[\d+\])\1+/g, '$1') };
}

// Never fails a search: without an answer the results stand for themselves.
export async function readAiAnswer(page: Page, results: SearchResult[] = [], waitMs = WAIT_MS): Promise<AiAnswer | undefined> {
  try {
    const deadline = Date.now() + waitMs;
    let last = '', settled = 0, finished = false;
    for (;;) {
      const progress = await page.evaluate(progressInBrowser, BOX);
      const request = requests.get(page);
      if (!progress?.chars && (!request?.sent || request.endedAt && Date.now() - request.endedAt > RENDER_MS)) return undefined;
      const state = JSON.stringify(progress);
      settled = progress?.chars && state === last ? settled + 1 : 0;
      last = state;
      // The list of sources comes last. An answer without one is finished when it stops growing.
      finished = settled >= (progress?.sources ? 1 : SETTLED_POLLS);
      if (finished || Date.now() >= deadline) break;
      await new Promise(resolveDelay => setTimeout(resolveDelay, POLL_MS));
    }
    const found = await page.evaluate(readInBrowser, BOX);
    // When Google already hid the address of a result, it is not asked for more.
    return found ? await completeAiAnswer({ ...found, partial: !finished }, new GoogleLinks(results.some(row => isGoogleLink(row.url))), results) : undefined;
  } catch { return undefined; }
}

const REPLY_CHARS = 1_500, PARALLEL_REPLY_CHARS = 4_000, MIN_REPLY_CHARS = 350;

// One answer may take as much as two results; the answers of parallel queries share a fixed amount.
export const replyChars = (queries: number): number => Math.max(MIN_REPLY_CHARS, Math.min(REPLY_CHARS, Math.floor(PARALLEL_REPLY_CHARS / Math.max(1, queries))));
