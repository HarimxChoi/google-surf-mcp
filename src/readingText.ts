// A shorter form of a stored text for reading: only parts are left out, so every place in it leads back to the stored text.
export interface ReadingText {
  text: string;
  // Place of a span of the reading text in the stored text, and the other way round.
  toStored(span: { start: number; end: number }): { start: number; end: number };
  toReading(position: number): number;
}

type Range = [start: number, end: number];

function leaveOut(stored: string, cuts: Range[]): ReadingText {
  const kept: Array<{ reading: number; stored: number; length: number }> = [];
  let text = '', at = 0;
  const keep = (end: number): void => { if (end > at) { kept.push({ reading: text.length, stored: at, length: end - at }); text += stored.slice(at, end); } };
  for (const [start, end] of cuts.sort((left, right) => left[0] - right[0] || right[1] - left[1])) { if (end <= at) continue; keep(start); at = Math.max(at, end); }
  keep(stored.length);
  const find = (position: number, key: 'reading' | 'stored') => {
    let low = 0, high = kept.length - 1;
    while (low < high) { const middle = Math.ceil((low + high) / 2); if (kept[middle][key] <= position) low = middle; else high = middle - 1; }
    return kept[low];
  };
  const place = (position: number): number => { const part = find(position, 'reading'); return part ? part.stored + position - part.reading : 0; };
  return {
    text,
    toStored: ({ start, end }) => end <= start ? { start: place(start), end: place(start) } : { start: place(start), end: place(end - 1) + 1 },
    toReading: position => { const part = find(position, 'stored'); return !part || position < part.stored ? 0 : part.reading + Math.min(position - part.stored, part.length); },
  };
}

const TARGET = /^(?:<|https?:|mailto:|tel:|data:|#|\.{0,2}\/)/i;

// End of a Markdown link target that starts behind its opening parenthesis, or -1.
function targetEnd(text: string, start: number): number {
  let depth = 0, quoted = false;
  for (let at = start; at < text.length && at < start + 4_000; at++) {
    const letter = text[at];
    if (letter === '\\') at++;
    else if (letter === '\n' && text[at + 1] === '\n') return -1;
    else if (letter === '"' && (quoted || /\s/.test(text[at - 1]))) quoted = !quoted;
    else if (quoted) continue;
    else if (letter === '(') depth++;
    else if (letter === ')' && depth-- === 0) return at;
  }
  return -1;
}

// Addresses of links and whole pictures take much of a web page and say little. Code stays as it is.
export function withoutLinkTargets(stored: string): ReadingText {
  const cuts: Range[] = [];
  let open: Array<{ at: number; picture: boolean; words: boolean }> = [], fence = false;
  for (let at = 0; at < stored.length; at++) {
    const letter = stored[at];
    if (letter === '\n') {
      if (stored[at + 1] === '\n') open = [];
      continue;
    }
    if ((letter === '`' || letter === '~') && stored.startsWith(letter.repeat(3), at) && !stored.slice(stored.lastIndexOf('\n', at - 1) + 1, at).trim()) { fence = !fence; at += 2; continue; }
    if (fence) continue;
    if (letter === '\\') { at++; continue; }
    if (letter === '`') { const end = stored.indexOf('`', at + 1), line = stored.indexOf('\n', at); if (end > 0 && (line < 0 || end < line)) { open.forEach(link => { link.words = true; }); at = end; } continue; }
    if (letter === '[') { open.push({ at, picture: stored[at - 1] === '!', words: false }); continue; }
    if (letter !== ']') { if (/[\p{L}\p{N}]/u.test(letter)) open.forEach(link => { link.words = true; }); continue; }
    const link = open.pop();
    if (!link || stored[at + 1] !== '(' || !TARGET.test(stored.slice(at + 2, at + 12))) continue;
    const end = targetEnd(stored, at + 2);
    if (end < 0) continue;
    if (link.picture) { cuts.push([link.at - 1, end + 1]); if (open.length) open.at(-1)!.words = false; }
    // A mark such as [#](#part) or a linked picture leaves nothing to read.
    else if (!link.words) cuts.push([link.at, end + 1]);
    else cuts.push([link.at, link.at + 1], [at, end + 1]);
    at = end;
  }
  return leaveOut(stored, cuts);
}

// Text of a PDF keeps the spaces of its layout. Three of them still tell columns apart.
export function withoutLayoutSpace(stored: string): ReadingText {
  const cuts: Range[] = [];
  for (const match of stored.matchAll(/^[ \t]+/gm)) cuts.push([match.index!, match.index! + match[0].length]);
  for (const match of stored.matchAll(/(?<=\S)[ \t]{4,}(?=\S)/g)) cuts.push([match.index! + 3, match.index! + match[0].length]);
  for (const match of stored.matchAll(/(?<=\S)[ \t]+$/gm)) cuts.push([match.index!, match.index! + match[0].length]);
  for (const match of stored.matchAll(/\n[ \t]*\n(?:[ \t]*\n)+/g)) cuts.push([match.index! + 2, match.index! + match[0].length]);
  return leaveOut(stored, cuts);
}
