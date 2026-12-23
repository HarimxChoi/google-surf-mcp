import { describe, expect, it } from 'vitest';
import { bestPassage, PathIndex, queryWords, sumWordScores, WordIndex } from '../src/research/anyWords.js';

describe('partial word matching', () => {
  it('drops filler words, duplicates and single letters', () => {
    expect(queryWords('the GPU and the gpu of a kernel').map(forms => forms[0])).toEqual(['gpu', 'kernel']);
    expect(queryWords('')).toEqual([]);
    expect(queryWords('the of and')).toEqual([]);
  });

  it('keeps a single identifier whole', () => {
    expect(queryWords('unique_code_token')).toEqual([['unique_code_token']]);
    const rows = ['unique code token', 'another token', 'dequantizeWeights'], index = new WordIndex(rows.length, row => rows[row]);
    expect(index.search(queryWords('unique_code_token'), 5).map(hit => hit.row)).toEqual([0]);
    expect(index.search(queryWords('dequantizeWeights'), 5).map(hit => hit.row)).toEqual([2]);
  });

  it('adds simple English endings and Korean particles as alternative spellings', () => {
    expect(queryWords('weights')[0]).toContain('weight');
    expect(queryWords('예산을')[0]).toEqual(['예산을', '예산']);
    expect(queryWords('GPU에서 돌린 weights를')).toEqual([['gpu에서', 'gpu'], ['돌린'], ['weights를', 'weights', 'weight']]);
  });

  it('finds English text for a Korean question when asked to', () => {
    const rows = ['restores the rotated matrix', 'splits a file', 'unrelated'], index = new WordIndex(rows.length, row => rows[row]);
    const find = (query: string, english: boolean) => index.search(queryWords(query, 14, english), 5).map(hit => hit.row);
    expect(find('행렬을 되돌리는 함수', true)).toEqual([0]);
    expect(find('파일 분할', true)).toEqual([1]);
    expect(find('행렬을 되돌리는 함수', false)).toEqual([]);
    expect(queryWords('정답행렬을', 14, true)).toEqual([expect.arrayContaining(['정답행렬을', 'answer']), expect.arrayContaining(['matrix'])]);
    expect(queryWords('restore the matrix', 14, true)).toEqual(queryWords('restore the matrix'));
  });

  it('sums over words but counts one word once', () => {
    const found = new Map([['weights', [{ id: 'a', s: 2 }]], ['weight', [{ id: 'a', s: 3 }, { id: 'b', s: 1 }]], ['gpu', [{ id: 'b', s: 5 }]]]);
    const ranked = sumWordScores([['weights', 'weight'], ['gpu']], found, row => row.id, row => row.s);
    expect(ranked.map(([id, entry]) => [id, entry.score])).toEqual([['b', 6], ['a', 3]]);
  });

  it('ranks rows that hold more of the words first and splits identifiers', () => {
    const rows = ['dequantizeWeights on GPU', 'weights only', undefined, 'Q4 budget note', 'version 4 only'];
    const index = new WordIndex(rows.length, row => rows[row]);
    expect(index.search([['dequantize'], ['weights']], 5).map(hit => hit.row)).toEqual([0, 1]);
    expect(index.search([['q4']], 5).map(hit => hit.row)).toEqual([3]);
    expect(index.search([['weights']], 5, row => row !== 1).map(hit => hit.row)).toEqual([0]);
    expect(index.search([['absent']], 5)).toEqual([]);
  });

  it('scores a passage where the words are close together above one where they are far apart', () => {
    const gap = Array(100).fill('x').join('\n'), words = [['dequantize'], ['gpu']];
    expect(bestPassage('dequantize\ngpu', words, [1, 1])).toBeGreaterThan(bestPassage(`dequantize\n${gap}\ngpu`, words, [1, 1]));
    expect(bestPassage('', words, [1, 1])).toBe(0);
  });

  it('gives the same match about the same score in a small and a large index', () => {
    const score = (size: number): number => new WordIndex(size, row => row === 0 ? 'cedar kernel report' : `other text number${row}`)
      .search(queryWords('cedar kernel'), 1)[0].score;
    expect(score(2_000) / score(100)).toBeGreaterThan(0.95);
    expect(score(2_000) / score(100)).toBeLessThan(1.1);
  });

  it('handles an empty index', () => {
    expect(new WordIndex(0, () => undefined).search([['gpu']], 5)).toEqual([]);
  });

  it('finds files by words in their path', () => {
    const paths = new PathIndex(2, [{ content_hash: 'x', path: 'src/cudaKernels/gemv.cu' }, { content_hash: 'y', path: 'docs/readme.md' }]);
    expect(paths.lookup('kernels').map(hit => hit.content_hash)).toEqual(['x']);
    expect(paths.lookup('missing')).toEqual([]);
  });
});
