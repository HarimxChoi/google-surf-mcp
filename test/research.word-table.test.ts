import { describe, expect, it } from 'vitest';
import { WordIndex } from '../src/research/anyWords.js';
import { tokens, WordTable } from '../src/research/wordTable.js';

function read(table: WordTable, text: string): string[] {
  const found: number[] = [];
  table.read(text, id => found.push(id));
  const names = [...table.words().keys()];
  return found.map(id => names[id]);
}

describe('word table', () => {
  it.each([
    '', ' ', 'plain words', 'camelCaseName HTTPServer aBcD x', 'q4_k_m v1.2.0 0x1F', 'end9', 'naïve café', 'e\u0301te\u0301 abcÉd',
    '프로젝트를 q4로 빌드BuildA', 'ΑΣ.Β ΟΔΟΣ', '\u0130stanbul \u212Aelvin', 'a—b “quoted”', '\ud835\udc00bc \ud800x', '１２ ٣٤ x٣', '__proto__ constructor', 'tab\tnew\nline\0nul',
  ])('splits %j like the regular expressions', text => {
    expect(read(new WordTable(), text)).toEqual(tokens(text));
  });

  it('splits random mixed text like the regular expressions', () => {
    const letters = [...'abzABZ019 _-.\'’\n가각한éÉßσΣς\u0301\u0130İıＡ٣²½😀\ud835\udc00'];
    let seed = 7;
    const next = (size: number) => (seed = (seed * 48271) % 2147483647) % size;
    const table = new WordTable();
    for (let round = 0; round < 3_000; round++) {
      const text = Array.from({ length: next(40) }, () => letters[next(letters.length)]).join('');
      expect(read(table, text), JSON.stringify(text)).toEqual(tokens(text));
    }
  });

  it('keeps every word apart while the table grows', () => {
    const words = Array.from({ length: 70_000 }, (_, n) => `w${String.fromCharCode(97 + n % 26)}${n.toString(26).replace(/\d/g, digit => 'qrstuvwxyz'[Number(digit)])}`);
    const table = new WordTable();
    words.forEach(word => table.read(word, () => {}));
    expect([...table.words().keys()]).toEqual([...new Set(words.flatMap(tokens))]);
  });

  it('counts words per text', () => {
    const { counts, rows, offsets, ids, lengths, average } = new WordIndex(3, row => ['b a b', undefined, 'A가 a'][row]).state;
    expect([...ids]).toEqual([['b', 0], ['a', 1], ['a가', 2]]);
    expect([[...offsets], [...rows], [...counts], [...lengths], average]).toEqual([[0, 1, 3, 4], [0, 0, 2, 2], [2, 1, 1, 1], [3, 0, 2], 2.5]);
  });
});
