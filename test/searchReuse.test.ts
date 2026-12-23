import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDeps, searchParallelTool, searchTool, type Deps } from '../src/agent.js';
import { _resetCache } from '../src/cache.js';
import { ResearchService } from '../src/research/service.js';

const rows = (query: string, count: number) => Array.from({ length: count }, (_, n) => ({ title: `${query} ${n}`, url: `https://example.com/${encodeURIComponent(query)}/${n}`, description: 'text' }));
const outcome = (query: string, count: number, aiAnswer = false) => ({ results: rows(query, count), dropped: 0, dropped_reasons: [],
  ...(aiAnswer ? { ai_answer: { text: `About ${query}. [1]`, sources: [{ title: 'S', url: 'https://source.example/' }] } } : {}) });

describe('searches are made once', () => {
  let root: string, deps: Deps, search: ReturnType<typeof vi.fn>, searchMany: ReturnType<typeof vi.fn>;
  beforeEach(async () => {
    _resetCache?.();
    root = await mkdtemp(join(tmpdir(), 'surf-reuse-'));
    search = vi.fn(async (query: string, limit: number, opts: { aiAnswer?: boolean }) => outcome(query, limit, opts.aiAnswer));
    searchMany = vi.fn(async (queries: string[], limit: number, opts: { aiAnswerFor?: number[] }) => queries.map((query, index) => query === 'broken' ? { query, error: 'no page' }
      : { query, outcome: outcome(query, limit, opts.aiAnswerFor?.includes(index)) }));
    deps = { ...initDeps({ SURF_PROFILE_ROOT: root, SURF_CACHE_ROOT: join(root, 'cache'), SURF_RATE_LIMIT_PER_MIN: '1000' } as NodeJS.ProcessEnv), nativeBrowser: { search, searchMany } } as unknown as Deps;
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  type Group = { query: string; results: unknown[]; ai_answer?: { text: string }; error?: string };
  const parallel = async (queries: string[], ai_answer_for?: number[], limit = 5) => (await searchParallelTool({ queries, limit, ai_answer_for }, deps)).structuredContent!.results as Group[];

  it('keeps a whole page of results for later requests', async () => {
    expect((await searchTool({ query: 'one', limit: 3 }, deps)).structuredContent?.results).toHaveLength(3);
    expect(search.mock.calls[0][1]).toBe(10);
    expect((await searchTool({ query: 'one', limit: 9 }, deps)).structuredContent).toMatchObject({ meta: { cache: 'hit' }, results: rows('one', 9), ai_answer: { text: 'About one. [1]' } });
    expect((await parallel(['one', 'two']))[0].results).toHaveLength(5);
    expect(search).toHaveBeenCalledTimes(1);
    expect(searchMany.mock.calls.map(call => call[0])).toEqual([['two']]);
  });

  it('reads the AI answer of the first query unless others are chosen', async () => {
    const answers = (groups: Group[]) => groups.map(group => Boolean(group.ai_answer));
    expect(answers(await parallel(['a', 'b', 'c']))).toEqual([true, false, false]);
    expect(searchMany.mock.calls[0][2].aiAnswerFor).toEqual([0]);
    // `b` is searched again, because its answer was not read before.
    expect(answers(await parallel(['a', 'b', 'c'], [1]))).toEqual([false, true, false]);
    expect(searchMany.mock.calls[1].slice(0, 1)).toEqual([['b']]);
    expect(answers(await parallel(['a', 'b', 'c'], []))).toEqual([false, false, false]);
    expect(searchMany).toHaveBeenCalledTimes(2);
  });

  it('asks again only for a query that failed', async () => {
    expect((await parallel(['good', 'broken'])).map(group => [group.results.length, group.error])).toEqual([[5, undefined], [0, 'no page']]);
    await parallel(['good', 'broken']);
    expect(searchMany.mock.calls.map(call => call[0])).toEqual([['good', 'broken'], ['broken']]);
  });
});

it('gives back the stored text of a page of the same project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'surf-stored-'));
  const service = new ResearchService({ enabled: true, root, endpoint: 'mem://', vectorModel: '' });
  try {
    await service.createProject('P', 'p'); await service.createProject('Q', 'q');
    const content = Array.from({ length: 200 }, (_, n) => `Line ${n} of the stored page.`).join('\n'), url = 'https://example.com/page?utm_source=x';
    await service.capture({ tool: 'extract', project_id: 'p', payload: { title: 'Stored page', url, content, extraction_quality: 'full_text' } });
    expect(await service.storedPage('p', 'https://example.com/page', 60_000)).toMatchObject({ title: 'Stored page', content, captured_at: expect.any(String) });
    expect(await service.storedPage('p', url, -1)).toBeUndefined();
    expect(await service.storedPage('q', url, 60_000)).toBeUndefined();
    expect(await service.storedPage('p', 'https://example.com/other', 60_000)).toBeUndefined();
  } finally { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); }
});
