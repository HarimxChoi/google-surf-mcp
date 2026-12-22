import { expect, it } from 'vitest';
import { identityKey } from '../src/research/identity.js';

it('gives one key to the pages of one paper', () => {
  for (const url of ['https://arxiv.org/abs/2505.07004', 'http://www.arxiv.org/pdf/2505.07004v3.pdf', 'https://arxiv.org/html/2505.07004v1#S2', 'https://ar5iv.org/abs/2505.07004']) {
    expect(identityKey(url)).toBe('arxiv:2505.07004');
  }
  expect(identityKey('https://openreview.net/pdf?id=AbC')).toBe(identityKey('https://openreview.net/forum?id=AbC&noteId=x'));
  expect(identityKey('https://dx.doi.org/10.1145/ABC.1')).toBe('doi:10.1145/abc.1');
});

it('ignores only the parts of an address that never choose a page', () => {
  expect(identityKey('http://www.Example.com/a/?utm_source=x&b=2&a=1#top')).toBe(identityKey('https://example.com/a?a=1&b=2'));
  for (const [left, right] of [['https://e.com/story_7', 'https://e.com/story_8'], ['https://e.com/?p=1', 'https://e.com/?p=2'], ['https://e.com/#!/a', 'https://e.com/#!/b'],
    ['https://e.com/A', 'https://e.com/a'], ['https://arxiv.org/abs/2505.07004', 'https://arxiv.org/abs/2505.07005'], ['https://openreview.net/forum?id=AbC', 'https://openreview.net/forum?id=abc']]) {
    expect(identityKey(left)).not.toBe(identityKey(right));
  }
  expect(identityKey('surf://projects/p/files/x')).toBe('surf://projects/p/files/x');
  expect(identityKey('not a url')).toBeUndefined();
});
