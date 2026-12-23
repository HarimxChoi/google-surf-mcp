import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { functionCards } from '../src/research/functionCards.js';
import { ResearchService } from '../src/research/service.js';

const symbol = (id: string, entry: string, name: string, start_line: number, end_line: number) => ({ symbol_id: id, project_id: 'p',
  source_entry_id: entry, language: 'python', kind: 'function' as const, name, start_line, end_line, start_column: 0, end_column: 0 });

it('describes a function by place, split name, comment and body, and marks copies', () => {
  const body = ['def get_had20(dim):', '    # local note', '    return hadamard_matrix(20, dtype=float32)', ''];
  const files = [{ source_entry_id: 'a', path: 'lib/matmulHad.py', text: ['# Fixed Hadamard matrix', ...body].join('\n') },
    { source_entry_id: 'b', path: 'other/copy.py', text: body.map(line => line.replace('# local note', '# another note').replace(/ {4}/, '\t')).join('\n') },
    { source_entry_id: 'c', path: 'other/changed.py', text: body.join('\n').replace('20, dtype', '21, dtype') }];
  const cards = functionCards(files, [symbol('1', 'a', 'get_had20', 2, 4), symbol('2', 'b', 'get_had20', 1, 3), symbol('3', 'c', 'get_had20', 1, 3)]);
  expect(cards[0].text).toContain('lib matmul Had py');
  expect(cards[0].text).toContain('get had20');
  expect(cards[0].text).toContain('Fixed Hadamard matrix');
  expect(cards[0].clone).toBe(cards[1].clone);
  expect(cards[0].clone).not.toBe(cards[2].clone);
});

it('finds a function by its words and returns copies once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'surf-cards-')), source = join(root, 'repo');
  mkdirSync(join(source, 'x'), { recursive: true });
  const code = 'export function mergeOverlappingIntervals(rows: number[][]): number[][] {\n  // sweep from the left\n  return rows.sort((a, b) => a[0] - b[0]);\n}\n';
  writeFileSync(join(source, 'one.ts'), code); writeFileSync(join(source, 'x', 'two.ts'), `${code}export const unrelated = 1;\n`);
  writeFileSync(join(source, 'three.ts'), 'export function openSocket(port: number): number {\n  const chosen = port || 8080;\n  return chosen;\n}\n');
  const service = new ResearchService({ enabled: true, root, endpoint: 'mem://', vectorModel: '' });
  try {
    await service.createProject('P', 'p');
    await service.indexProject({ project_id: 'p', roots: [{ label: 'repo', path: source }] });
    await service.waitForIdle();
    const hits = await service.maintenanceStore().searchFunctionCards('p', [['merge'], ['intervals'], ['overlapping']], 5);
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toContain('mergeOverlappingIntervals');
    expect((await service.searchBatch('p', 'merge overlapping intervals by sweep', [], 5)).results[0].url).toBe(hits[0].url);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

it('writes the function texts of a project that was indexed before they existed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'surf-cards-')), source = join(root, 'repo');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'one.ts'), 'export function mergeOverlappingIntervals(rows: number[][]): number[][] {\n  return rows.sort((a, b) => a[0] - b[0]);\n}\n');
  const service = new ResearchService({ enabled: true, root, endpoint: 'mem://', vectorModel: '', fastSearch: false });
  try {
    await service.createProject('P', 'p');
    await service.indexProject({ project_id: 'p', roots: [{ label: 'repo', path: source }] });
    await service.waitForIdle();
    const store = service.maintenanceStore();
    expect(await store.searchFunctionCards('p', [['intervals']], 5)).toHaveLength(0);
    Object.assign(service, { fast: true, recoveredDirtyProjects: false });
    await service.listProjects();
    await service.waitForIdle();
    expect(await store.searchFunctionCards('p', [['intervals']], 5)).toHaveLength(1);
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});

it('builds the search indexes after indexing, not during the next question', async () => {
  const root = await mkdtemp(join(tmpdir(), 'surf-cards-')), source = join(root, 'repo');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'one.ts'), 'export function mergeOverlappingIntervals(rows: number[][]): number[][] {\n  return rows.sort((a, b) => a[0] - b[0]);\n}\n');
  const service = new ResearchService({ enabled: true, root, endpoint: 'mem://', vectorModel: '' });
  try {
    await service.createProject('P', 'p');
    await service.indexProject({ project_id: 'p', roots: [{ label: 'repo', path: source }] });
    await service.waitForIdle();
    const store = service.maintenanceStore(), reads = [vi.spyOn(store, 'listFunctionCards'), vi.spyOn(store, 'loadGraphArtifact'),
      vi.spyOn(store.searchIndexes as unknown as { loadTexts: () => unknown }, 'loadTexts')];
    expect((await service.searchBatch('p', 'merge overlapping intervals', [], 5)).results).toHaveLength(1);
    expect(reads.map(read => read.mock.calls.length)).toEqual([0, 0, 0]);
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});
