import { createHash } from 'node:crypto';
import { cleanCapturedText, type EvidenceSelection, type EvidenceSpan } from './evidence.js';

const SENTENCES = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const SENTENCE_CHARS = 260, LEAD_SHARE = 0.4;

interface Section { heading?: EvidenceSpan; level: number; prose: EvidenceSpan[]; length: number }

// Paragraphs of running text: no headings, code, tables, pictures or bare link lists.
const isProse = (text: string): boolean => text.length >= 40 && !/^\s*(?:#{1,6}\s|```|~~~|\||>?\s*!\[|[-*+]\s*\[[^\]]*\]\([^)]*\)\s*$)/.test(text)
  && text.replace(/\[[^\]]*\]\([^)]*\)/g, '').trim().length >= 30;

function sentences(text: string, span: EvidenceSpan, limit: number): EvidenceSpan {
  let end = span.start;
  for (const { index, segment } of SENTENCES.segment(text.slice(span.start, span.end))) {
    const next = span.start + index + segment.trimEnd().length;
    if (next - span.start > limit) break;
    end = next;
  }
  if (end === span.start) {
    const space = text.lastIndexOf(' ', span.start + limit);
    end = Math.min(span.end, space > span.start + limit / 2 ? space : span.start + limit);
  }
  return { start: span.start, end };
}

function sections(text: string): Section[] {
  const found: Section[] = [{ level: 0, prose: [], length: 0 }];
  let fence = false;
  for (const match of text.matchAll(/[^\n]+(?:\n(?!\s*\n)[^\n]+)*/g)) {
    const start = match.index!, block = match[0], wasFence = fence;
    if ((block.match(/^\s*(?:```|~~~)/gm)?.length ?? 0) % 2) fence = !fence;
    if (wasFence || /^\s*(?:```|~~~)/.test(block)) { found.at(-1)!.length += block.length; continue; }
    const line = block.split('\n', 1)[0], heading = /^(#{1,4})\s+\S/.exec(line);
    if (heading) found.push({ heading: { start, end: start + line.trimEnd().length }, level: heading[1].length, prose: [], length: 0 });
    const body = heading ? { start: start + line.length + 1, end: start + block.length } : { start, end: start + block.length };
    const section = found.at(-1)!;
    section.length += Math.max(0, body.end - body.start);
    if (section.prose.length < 6 && body.end > body.start && isProse(text.slice(body.start, body.end))) section.prose.push(body);
  }
  return found;
}

const joined = (text: string, spans: EvidenceSpan[]): string => spans.map(span => text.slice(span.start, span.end)).join('\n\n');

function merge(text: string, spans: EvidenceSpan[]): EvidenceSpan[] {
  const out: EvidenceSpan[] = [];
  for (const span of spans.slice().sort((left, right) => left.start - right.start)) {
    const last = out.at(-1);
    if (last && (span.start <= last.end || !text.slice(last.end, span.start).trim())) last.end = Math.max(last.end, span.end);
    else out.push({ ...span });
  }
  return out;
}

// What a page is about, in its own words, when no question was asked: its beginning, then every section by its heading and first sentence.
// Main sections come before their parts, and long ones before short ones, when space runs out. The spans tell a later read what was already seen.
export function mainPoints(value: string, maxChars: number): EvidenceSelection {
  const text = cleanCapturedText(value), captured_hash = createHash('sha256').update(text).digest('hex'), budget = Math.max(0, Math.floor(maxChars));
  const result = (spans: EvidenceSpan[]): EvidenceSelection => {
    const body = joined(text, spans);
    return { text: body, spans, captured_hash, captured_length: text.length, truncated: body.length < text.length };
  };
  if (text.length <= budget) return result(text ? [{ start: 0, end: text.length }] : []);
  const parts = sections(text), named = parts.filter(part => part.heading);
  if (named.length < 3) return result([sentences(text, { start: 0, end: text.length }, budget)]);
  const opening = parts.find(part => part.prose.length);
  let chosen: EvidenceSpan[] = [], size = 0;
  const add = (...spans: EvidenceSpan[]): void => {
    const next = merge(text, [...chosen, ...spans]), length = next.reduce((sum, span, index) => sum + span.end - span.start + (index ? 2 : 0), 0);
    if (length <= budget) { chosen = next; size = length; }
  };
  if (opening?.heading) add(opening.heading);
  const lead = Math.max(SENTENCE_CHARS, Math.floor(budget * LEAD_SHARE));
  for (const paragraph of opening?.prose ?? []) if (size < lead - 40) add(sentences(text, paragraph, lead - size));
  const order = named.filter(part => part !== opening).sort((left, right) => left.level - right.level || right.length - left.length || left.heading!.start - right.heading!.start);
  // Headings first: they show what can be asked for. A third of the space stays for sentences.
  for (const part of order) if (size < budget * 0.65) add(part.heading!);
  for (const part of order) if (part.prose.length && chosen.some(span => span.start <= part.heading!.start && part.heading!.end <= span.end)) add(sentences(text, part.prose[0], SENTENCE_CHARS));
  return result(chosen);
}
