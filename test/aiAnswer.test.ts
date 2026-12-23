import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { GoogleLinks } from '../src/googleLinks.js';
import { completeAiAnswer, expectAiAnswer, fitAiAnswer, readAiAnswer, replyChars } from '../src/aiAnswer.js';
import { leanSearch } from '../src/leanResponse.js';
import { formatToolResponse } from '../src/response.js';
import { mapSearchApiAnswer } from '../src/searchApi.js';

const pages: Record<string, string> = { wiki: 'https://github.com/wiki#:~:text=cache', blog: 'https://blog.example/rocksdb', other: 'https://other.example/' };
const resolve = async (value: string) => ({ url: pages[new URL(value).searchParams.get('url')!] });

describe('Google AI answer', () => {
  let browser: Browser, page: Page;
  const html = readFileSync(new URL('./fixtures/serp-ai-answer.html', import.meta.url), 'utf8');
  beforeAll(async () => { browser = await chromium.launch({ headless: true }); page = await browser.newPage();
    vi.stubGlobal('fetch', async (input: URL | string) => { const { url } = await resolve(String(input)); return new Response(null, url ? { status: 302, headers: { location: url } } : { status: 404 }); }); }, 30_000);
  afterAll(async () => { vi.unstubAllGlobals(); await browser?.close(); });

  it('reads the text with its lists, table and code, and the pages it names', async () => {
    await page.setContent(html);
    expect(await readAiAnswer(page)).toEqual({ text: [
      'RocksDB’s block cache holds uncompressed blocks. It can be shared. [1]',
      '## How reads use it',
      '1. MemTable first: Lookups check memory. [2]',
      '2. Then the cache: A miss reads the disk.',
      '- Policies:',
      '  - LRUCache: the default.',
      'Store | Shape', 'RocksDB | LSM tree',
      '```', 'cache = LRUCache(1 << 30)', 'use(cache)', '```',
    ].join('\n'), sources: [{ title: 'Block Cache · Wiki', url: 'https://github.com/wiki' }, { title: 'How RocksDB works', url: 'https://blog.example/rocksdb' }] });
  });

  it('does not wait on a page that asks for no answer', async () => {
    await page.setContent('<div id="search"><h3>Result</h3></div>');
    expectAiAnswer(page);
    const started = Date.now();
    expect(await readAiAnswer(page)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(400);
  });

  it('waits for an answer that arrives later and returns what is there at the deadline', async () => {
    await page.setContent('<div id="late"></div>');
    await page.evaluate(late => { setTimeout(() => { document.querySelector('#late')!.innerHTML = late; }, 600); }, html.replace(/^[\s\S]*?<body>/, ''));
    vi.spyOn(page, 'evaluate').mockResolvedValueOnce({ chars: 0, sources: 0 });
    // The first look is mocked as an empty box, the later ones see the page.
    expectAiAnswer(page);
    (page as unknown as { emit: (name: string, value: unknown) => void }).emit('request', { url: () => 'https://www.google.com/async/folsrch?x=1' });
    expect((await readAiAnswer(page))?.text).toContain('block cache');
    await page.setContent('<div data-aioc="x"><div data-container-id="main-col">Growing</div></div>');
    expect(await readAiAnswer(page, [], 0)).toEqual({ text: 'Growing', sources: [], partial: true });
  });

  it('leaves out a source that leads nowhere together with its mark', async () => {
    const answer = await completeAiAnswer({ text: 'One. [1] Two. [2] Three. [1] [3]', links: [{ title: 'A', url: 'https://www.google.com/search?q=x' },
      { title: 'B', url: 'https://www.google.com/goto?url=blog' }, { title: 'B again', url: 'https://www.google.com/goto?url=blog' }] }, new GoogleLinks(false, resolve));
    expect(answer).toEqual({ text: 'One. Two. [1] Three. [1]', sources: [{ title: 'B', url: pages.blog }] });
  });

  it('keeps the Google link of a source once Google hides addresses, and uses the address of a result with the same title', async () => {
    const asked: string[] = [], links = new GoogleLinks(false, async value => { asked.push(value); return value.endsWith('wiki') ? { url: 'https://wiki.example/' } : { reason: 'verification_required' }; });
    const link = (name: string) => `https://www.google.com/goto?url=${name}`;
    const answer = await completeAiAnswer({ text: 'A. [1] B. [2] C. [3] D. [4]', links: ['wiki', 'one', 'two', 'three'].map(name => ({ title: name, url: link(name) })) },
      links, [{ title: 'two', url: 'https://two.example/', description: '' }]);
    expect(answer?.sources.map(source => source.url)).toEqual(['https://wiki.example/', link('one'), 'https://two.example/', link('three')]);
    // The first refusal ends the questions.
    expect(asked).toEqual([link('wiki'), link('one')]);
  });

  it('shortens at a line and keeps only the sources of the kept text', () => {
    const answer = { text: `First line. [2]\n## Heading\n${'word '.repeat(60)}[1]`, sources: [{ title: 'A', url: 'https://a.example' }, { title: 'B', url: 'https://b.example' }] };
    expect(fitAiAnswer(answer, 40)).toEqual({ text: 'First line. [1]', sources: [answer.sources[1]], partial: true });
    expect(fitAiAnswer(answer, 10_000).sources).toEqual([answer.sources[1], answer.sources[0]]);
    expect(fitAiAnswer({ text: 'No marks.', sources: answer.sources }, 100).sources).toHaveLength(2);
    expect([1, 4, 12, 100].map(replyChars)).toEqual([1_500, 1_000, 350, 350]);
  });

  it('comes with the results of one query and of several', () => {
    const ai_answer = { text: 'Text. [1]', sources: [{ title: 'A', url: 'https://a.example' }] }, row = { title: 'R', url: 'https://r.example', description: 'd' };
    expect(leanSearch(formatToolResponse({ query: 'q', ai_answer, results: [row] }), {}).structuredContent).toEqual({ ai_answer, results: [row] });
    expect(leanSearch(formatToolResponse({ results: [{ query: 'q', ai_answer, results: [row] }, { query: 'p', results: [] }] }), {}).structuredContent)
      .toEqual({ results: [{ query: 'q', ai_answer, results: [row] }, { query: 'p', results: [] }] });
  });

  it('maps the answer of SearchApi and ignores one that needs a second request', async () => {
    const markdown = 'Best player. [0](https://a.example/x) [1](https://b.example/y#:~:text=z)\n\n## More\n\n- Item. [1](https://b.example/y#:~:text=z)\n\n[[0] - A](https://a.example/x)\n[[1] - B](https://b.example/y#:~:text=z)';
    expect(await mapSearchApiAnswer({ ai_overview: { markdown, reference_links: [{ index: 0, title: 'A', link: 'https://a.example/x' }, { index: 1, title: 'B', link: 'https://b.example/y#:~:text=z' }] } }))
      .toEqual({ text: 'Best player. [1] [2]\n## More\n- Item. [2]', sources: [{ title: 'A', url: 'https://a.example/x' }, { title: 'B', url: 'https://b.example/y' }] });
    expect(await mapSearchApiAnswer({ ai_overview: { error: 'later', page_token: 't' } })).toBeUndefined();
  });
});
