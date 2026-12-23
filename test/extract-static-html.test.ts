import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extract } from '../src/extract.js';

const browser = vi.fn(async () => { throw new Error('browser opened'); });
beforeEach(() => { vi.stubEnv('SURF_ALLOW_PRIVATE', 'true'); browser.mockClear(); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const serve = (body: string | Uint8Array, type = 'text/html; charset=utf-8') => vi.stubGlobal('fetch', vi.fn(async () =>
  new Response(body, { headers: { 'content-type': type } })));
const paragraph = '<p>Static source reading keeps factual evidence and document provenance intact.</p>';
const article = `<html><head><title>Static fixture</title></head><body><nav><a href="/a">Home</a></nav>
  <main><article><h1>Static fixture</h1>${paragraph.repeat(12)}</article></main>
  <script>document.body.dataset.ran = 'yes';</script></body></html>`;

describe('static HTML extraction', () => {
  it('reads a server-rendered article without opening a browser', async () => {
    serve(article);
    const result = await extract(browser, 'http://localhost/article', { mode: 'full' });
    expect(browser).not.toHaveBeenCalled();
    expect(result).toMatchObject({ url: 'http://localhost/article', title: 'Static fixture', extraction_quality: 'full_text', truncated: false });
    expect(result.content).toContain('Static source reading keeps factual evidence');
    expect(result.content).not.toContain('document.body.dataset');
  });

  it('respects max_chars and fencing', async () => {
    serve(article);
    const result = await extract(browser, 'http://localhost/article', { mode: 'full', maxChars: 200, fence: true });
    expect(browser).not.toHaveBeenCalled();
    expect(result).toMatchObject({ length: 200, truncated: true });
    expect(result.source_length).toBeGreaterThan(200);
  });

  it.each([
    ['the content-type header', article, 'text/html; charset=windows-1252'],
    ['a meta tag', article.replace('<head>', '<head><meta charset="windows-1252">'), 'text/html'],
  ])('decodes a charset declared in %s', async (_where, page, type) => {
    serve(Buffer.from(page.replaceAll('factual evidence', 'factual évidence'), 'latin1'), type);
    const result = await extract(browser, 'http://localhost/article', { mode: 'full' });
    expect(browser).not.toHaveBeenCalled();
    expect(result.content).toContain('factual évidence');
  });

  it('reads undeclared UTF-8 as UTF-8', async () => {
    serve(Buffer.from(article.replaceAll('factual evidence', 'factual évidence')), 'text/html');
    const result = await extract(browser, 'http://localhost/article', { mode: 'full' });
    expect(browser).not.toHaveBeenCalled();
    expect(result.content).toContain('factual évidence');
  });

  it('falls back to the browser for a script-rendered shell', async () => {
    serve('<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>');
    const result = await extract(browser, 'http://localhost/app', { mode: 'full' });
    expect(browser).toHaveBeenCalledOnce();
    expect(result.error).toBe('browser opened');
  });

  it.each([
    ['tables that are kept in comments', article.replace('</article>', `</article><!-- <table>${'<tr><td>31.5</td></tr>'.repeat(40)}</table> -->`)],
    ['a fragment that is loaded later', article.replace('</article>', '<include-fragment src="/assets"></include-fragment></article>')],
    ['a region that is still busy', article.replace('</article>', '<div aria-busy="true"></div></article>')],
    ['placeholder rows', article.replace('</article>', `${'<div class="RowSkeleton"></div>'.repeat(5)}</article>`)],
    ['much more text outside the article', article.replace('</main>', `</main><div><ul>${'<li><a href="/x">Season totals and averages 1984</a></li>'.repeat(200)}</ul></div>`)],
  ])('opens the browser for a page with %s and keeps the article if that fails', async (_what, page) => {
    serve(page);
    const result = await extract(browser, 'http://localhost/partial', { mode: 'full' });
    expect(browser).toHaveBeenCalledOnce();
    expect(result.error).toBeUndefined();
    expect(result.content).toContain('Static source reading keeps factual evidence');
  });

  it('opens the browser when asked to render', async () => {
    serve(article);
    expect((await extract(browser, 'http://localhost/article', { mode: 'full', render: true })).error).toBe('browser opened');
  });

  it('falls back to the browser for a challenge page', async () => {
    serve(`<html><head><title>Just a moment...</title></head><body><main><article><h1>Just a moment</h1>
      ${'<p>Checking your browser before accessing the site. Cloudflare verifies you are human.</p>'.repeat(8)}</article></main></body></html>`);
    await extract(browser, 'http://localhost/challenge', { mode: 'full' });
    expect(browser).toHaveBeenCalledOnce();
  });

  it('always renders when SURF_EXTRACT_STATIC_HTML=false', async () => {
    vi.stubEnv('SURF_EXTRACT_STATIC_HTML', 'false');
    serve(article);
    await extract(browser, 'http://localhost/article', { mode: 'full' });
    expect(browser).toHaveBeenCalledOnce();
  });
});
