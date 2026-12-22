import { createHash } from 'node:crypto';
import type { CodeSymbolRecord } from './contracts.js';

// One searchable text per function: where it is, what it is called, its comment, signature and the start of its body.
export interface FunctionCard {
  entry_id: string;
  path: string;
  name: string;
  start_line: number;
  end_line: number;
  // Where the lines sit in the text that has this hash, so that a hit can show the current text and its pages.
  span_start: number;
  span_end: number;
  content_hash?: string;
  // Same code apart from comments and layout. Literals and operators count, because small edits there are different functions.
  clone: string;
  text: string;
}

const COMMENT = /^\s*(?:#|\/\/|\/\*|\*|--|"""|''')/;
const splitName = (value: string): string => value.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function normalizedCode(lines: string[]): string {
  return lines.filter(line => line.trim() && !COMMENT.test(line)).map(line => line.replace(/\s+/g, '')).join('\n');
}

// What no function covers: whole settings, notes and data files, and the code outside functions, in parts as long as a function card.
function fileParts(
  file: { source_entry_id: string; path: string }, lines: string[], maxChars: number, hash: (value: string) => string, minimum: number, maxParts = 20,
): Array<Omit<FunctionCard, 'span_start' | 'span_end'>> {
  const parts: Array<Omit<FunctionCard, 'span_start' | 'span_end'>> = [], head = splitName(file.path);
  for (let start = 0; start < lines.length && parts.length < maxParts;) {
    let end = start, text = '';
    while (end < lines.length && (end === start || text.length + Math.min(lines[end].length, 1_000) < maxChars - head.length)) {
      const line = lines[end++].slice(0, 1_000);
      if (line.trim()) text += `${line}\n`;
    }
    if (text.length > minimum) parts.push({ entry_id: file.source_entry_id, path: file.path, name: 'file', start_line: start + 1, end_line: end,
      clone: hash(text.replace(/\s+/g, '')), text: `${head}\n${text}`.slice(0, maxChars) });
    start = end;
  }
  return parts;
}

export function functionCards(
  files: Array<{ source_entry_id: string; path: string; text: string; content_hash?: string }>, symbols: CodeSymbolRecord[], maxChars = 1_600,
): FunctionCard[] {
  const byFile = new Map<string, CodeSymbolRecord[]>();
  for (const symbol of symbols) {
    const list = byFile.get(symbol.source_entry_id);
    if (list) list.push(symbol); else byFile.set(symbol.source_entry_id, [symbol]);
  }
  const cards: FunctionCard[] = [];
  const hash = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 24);
  for (const file of files) {
    const lines = file.text.split('\n').map(line => line.endsWith('\r') ? line.slice(0, -1) : line);
    const offsets = [0];
    for (let at = file.text.indexOf('\n'); at >= 0; at = file.text.indexOf('\n', at + 1)) offsets.push(at + 1);
    const span = (first: number, last: number) => ({ content_hash: file.content_hash, span_start: offsets[first - 1], span_end: offsets[last] ?? file.text.length });
    const rest = [...lines], before = cards.length;
    for (const symbol of byFile.get(file.source_entry_id) ?? []) {
      const start = Math.max(1, symbol.start_line), end = Math.min(lines.length, Math.max(start, symbol.end_line));
      // Symbols can be older than the text after an interrupted update.
      if (start > lines.length) continue;
      // Generated and minified files put many functions on one very long line.
      if (lines[start - 1].length > 1_000) continue;
      const body = lines.slice(start - 1, Math.min(end, start + 299)).map(line => line.slice(0, 1_000)), code = normalizedCode(body);
      if (code.length < 40) continue;
      let above = start - 1;
      while (above > 0 && start - above <= 12 && COMMENT.test(lines[above - 1])) above--;
      rest.fill('', above, end);
      cards.push({
        entry_id: file.source_entry_id, path: file.path, name: symbol.name, start_line: start, end_line: end, ...span(start, end),
        clone: hash(code),
        text: `${splitName(file.path)}\n${symbol.kind} ${symbol.name} ${splitName(symbol.name)}\n${[...lines.slice(above, start - 1), ...body].join('\n')}`
          .slice(0, maxChars),
      });
    }
    // A few loose lines next to functions say nothing; a small file on its own stays findable.
    cards.push(...fileParts(file, rest, maxChars, hash, cards.length > before ? 60 : 0)
      .map(part => ({ ...part, ...span(part.start_line, part.end_line) })));
  }
  return cards;
}

// The first card of every clone group.
export function distinctCards<T extends Pick<FunctionCard, 'clone'>>(cards: T[]): T[] {
  const seen = new Set<string>();
  return cards.filter(card => !seen.has(card.clone) && seen.add(card.clone));
}
