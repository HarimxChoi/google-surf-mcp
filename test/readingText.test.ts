import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { shapeExtractionResponse } from '../src/agent.js';
import { buildDocumentSourceMap } from '../src/documentSourceMap.js';
import { ResearchService } from '../src/research/service.js';
import { formatToolResponse } from '../src/response.js';
import { withoutLayoutSpace, withoutLinkTargets } from '../src/readingText.js';

describe('reading text', () => {
  it.each([
    ['A [tree](https://e.example/Tree_\\(data\\) "Tree (data)") here.', 'A tree here.'],
    ['[![Alt](https://e.example/i.png)](https://e.example/big) Next', ' Next'],
    ['## Title[#](#title)', '## Title'],
    ['![Chart](https://e.example/c.png "x")After', 'After'],
    ['See [a [nested] name](https://e.example/a_(b)) and [`code`](/api).', 'See a [nested] name and `code`.'],
    ['call items[0](x) and `[a](https://e.example)` stay', 'call items[0](x) and `[a](https://e.example)` stay'],
    ['```\n[a](https://e.example)\n```\n[b](https://e.example)', '```\n[a](https://e.example)\n```\nb'],
    ['[open](https://e.example without end', '[open](https://e.example without end'],
    ['Footnote [1] and [x] stay.', 'Footnote [1] and [x] stay.'], ['', ''],
  ])('leaves out the targets of %j', (stored, expected) => { expect(withoutLinkTargets(stored).text).toBe(expected); });

  it('leads back to the stored text', () => {
    const stored = 'One [two three](https://e.example/x) four ![p](https://e.example/p.png)five.', reading = withoutLinkTargets(stored);
    expect(reading.text).toBe('One two three four five.');
    const span = (part: string) => { const start = reading.text.indexOf(part); return reading.toStored({ start, end: start + part.length }); };
    const cut = ({ start, end }: { start: number; end: number }) => stored.slice(start, end);
    expect(cut(span('three'))).toBe('three');
    expect(cut(span('two three four'))).toBe('two three](https://e.example/x) four');
    expect(cut(span(reading.text))).toBe(stored);
    for (let at = 0; at < reading.text.length; at++) expect(reading.toReading(reading.toStored({ start: at, end: at + 1 }).start)).toBe(at);
  });

  it('keeps columns apart while layout spaces go', () => {
    const { text } = withoutLayoutSpace('      Title\n\n\n\n   Name          Size   \n   a             1\n');
    expect(text).toBe('Title\n\nName   Size\na   1\n');
  });
});

describe('replies in reading form', () => {
  const link = (words: string, n: number) => `[${words}](https://e.example/${'long-path-'.repeat(6)}${n})`;
  const content = Array.from({ length: 40 }, (_, n) => `## Part ${n}\n\nThe ${link(`topic${n}`, n)} explains ${link(`subject${n}`, n + 100)} in one sentence.`).join('\n\n');
  const read = (input: Record<string, unknown>) => shapeExtractionResponse(formatToolResponse({ url: 'https://e.example/page', title: 'T', content }), input, 'summary').structuredContent as Record<string, any>;

  it('leaves out link addresses, with places in the stored text', () => {
    const first = read({ query: 'topic7', max_chars: 300 });
    expect(first.content).toContain('The topic7 explains subject7 in one sentence.');
    expect(first.content).not.toContain('https://');
    expect(first.captured_length).toBe(content.length);
    expect(first.evidence_spans.map((span: { start: number; end: number }) => content.slice(span.start, span.end)).join()).toContain(link('topic7', 7));
    // The places of the first read keep its parts out of the second one.
    const second = read({ query: 'topic7 subject8', max_chars: 300, exclude_ranges: first.evidence_spans.map((span: { start: number; end: number }) => [span.start, span.end]) });
    expect(second.content).toContain('subject8');
    expect(second.content).not.toContain('topic7 ');
    expect(read({ query: 'topic7', max_chars: 900, links: true }).content).toContain(link('topic7', 7));
  });

  it('moves the page references of a PDF with its text', () => {
    const pages = [{ page: 1, text: '          First     page     about     cedar.' }, { page: 2, text: '          Second     page     about     maple.' }], text = pages.map(page => page.text).join('\n\n');
    const row = shapeExtractionResponse(formatToolResponse({ url: 'https://e.example/a.pdf', title: 'T', is_pdf: true, content: text, source_map: buildDocumentSourceMap(text, pages, 'a'.repeat(64)) }), { max_chars: 2_000 }, 'summary').structuredContent as Record<string, any>;
    expect(row.content).toBe('First   page   about   cedar.\n\nSecond   page   about   maple.');
    expect(row.source_refs.excerpt_pages.map(([start, end, page]: number[]) => [page, row.content.slice(start, end)])).toEqual([[1, 'First   page   about   cedar.'], [2, 'Second   page   about   maple.']]);
  });

  it('accepts a quote from a reply for a stored page with links', async () => {
    const root = await mkdtemp(join(tmpdir(), 'surf-quote-')), service = new ResearchService({ enabled: true, root, endpoint: 'mem://', vectorModel: '' });
    try {
      await service.createProject('P', 'p');
      await service.capture({ tool: 'extract', project_id: 'p', payload: { title: 'Page', url: 'https://e.example/page', content, extraction_quality: 'full_text' } });
      await service.waitForIdle();
      const [found] = (await service.searchBatch('p', 'topic7', [], 1)).results;
      const fact = (quote: string) => service.recordAssertion({ project_id: 'p', subject: 'topic7', predicate: 'explains', value: 'subject7', source: 'explicit', evidence_refs: [{ record_id: found.document_id, quote }] } as never);
      expect((await fact('The topic7 explains subject7 in one sentence.')).evidence_ids).toHaveLength(1);
      await expect(fact('The topic7 explains nothing.')).rejects.toThrow('quote not found');
    } finally { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); }
  });
});
