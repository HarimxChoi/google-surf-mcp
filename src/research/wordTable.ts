// Same splitting as the database analyzer: spaces, letter/digit/punctuation runs, camelCase; lower case.
export function tokens(text: string): string[] {
  return text.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase().match(/[\p{L}\p{M}]+|\p{N}+/gu) ?? [];
}

const LOWER = 1, UPPER = 2, DIGIT = 3;
const KIND = Uint8Array.from({ length: 128 }, (_, code) => code >= 97 && code <= 122 ? LOWER : code >= 65 && code <= 90 ? UPPER : code >= 48 && code <= 57 ? DIGIT : 0);

// Numbers the words of many texts in the order they appear, split as by `tokens`. Going through ASCII by character code
// takes a small part of the time of the regular expressions, which a first search of a large project would wait for.
export class WordTable {
  size = 0;
  private slots = new Int32Array(1 << 16);
  private hashes = new Int32Array(1 << 15);
  // Word n is letters[starts[n]] to letters[starts[n + 1]]. The word being read is written behind the last one.
  private starts = new Uint32Array((1 << 15) + 1);
  private letters = new Uint16Array(1 << 18);

  read(text: string, found: (id: number) => void): void {
    // The lower case of a sigma depends on the letters around its word.
    if (text.includes('\u03a3')) { for (const word of tokens(text)) found(this.add(word)); return; }
    for (let at = 0; at < text.length;) {
      const first = at;
      let code = text.charCodeAt(at), kind = code < 128 ? KIND[code] : 0;
      if (code < 128 && !kind) { at++; continue; }
      let end = this.starts[this.size], hash = 0;
      const digits = kind === DIGIT;
      while (kind && (kind === DIGIT) === digits) {
        if (end === this.letters.length) this.growLetters(end + 1);
        const letter = kind === UPPER ? code + 32 : code, lower = kind === LOWER;
        this.letters[end++] = letter;
        hash = Math.imul(hash ^ letter, 16777619);
        code = ++at < text.length ? text.charCodeAt(at) : 0;
        kind = code < 128 ? KIND[code] : 0;
        if (lower && kind === UPPER) break;
      }
      if (code < 128) { found(this.number(end, hash)); continue; }
      // Another script touches this word: everything up to the next ASCII separator goes through the regular expressions.
      while (at < text.length && ((code = text.charCodeAt(at)) >= 128 || KIND[code])) at++;
      for (const word of tokens(text.slice(first, at))) found(this.add(word));
    }
  }

  words(): Map<string, number> {
    const words = new Map<string, number>();
    for (let id = 0; id < this.size; id++) {
      let word = '';
      for (let at = this.starts[id]; at < this.starts[id + 1]; at += 4_096) word += String.fromCharCode(...this.letters.subarray(at, Math.min(at + 4_096, this.starts[id + 1])));
      words.set(word, id);
    }
    return words;
  }

  private add(word: string): number {
    let end = this.starts[this.size], hash = 0;
    if (end + word.length > this.letters.length) this.growLetters(end + word.length);
    for (let at = 0; at < word.length; at++) {
      const letter = word.charCodeAt(at);
      this.letters[end++] = letter;
      hash = Math.imul(hash ^ letter, 16777619);
    }
    return this.number(end, hash);
  }

  private number(end: number, hash: number): number {
    const start = this.starts[this.size], mask = this.slots.length - 1;
    let slot = (hash ^ hash >>> 15) & mask;
    search: for (; this.slots[slot]; slot = slot + 1 & mask) {
      const id = this.slots[slot] - 1, from = this.starts[id];
      if (this.hashes[id] !== hash || this.starts[id + 1] - from !== end - start) continue;
      for (let at = start; at < end; at++) if (this.letters[at] !== this.letters[from + at - start]) continue search;
      return id;
    }
    const id = this.size++;
    this.slots[slot] = id + 1; this.hashes[id] = hash; this.starts[id + 1] = end;
    if (this.size === this.hashes.length) this.growTable();
    return id;
  }

  private growLetters(needed: number): void {
    const grown = new Uint16Array(Math.max(this.letters.length * 2, needed));
    grown.set(this.letters);
    this.letters = grown;
  }

  private growTable(): void {
    const hashes = new Int32Array(this.size * 2), starts = new Uint32Array(this.size * 2 + 1), slots = new Int32Array(this.size * 4), mask = slots.length - 1;
    hashes.set(this.hashes); starts.set(this.starts);
    for (let id = 0; id < this.size; id++) {
      let slot = (hashes[id] ^ hashes[id] >>> 15) & mask;
      while (slots[slot]) slot = slot + 1 & mask;
      slots[slot] = id + 1;
    }
    this.hashes = hashes; this.starts = starts; this.slots = slots;
  }
}
