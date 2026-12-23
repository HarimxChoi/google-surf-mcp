import { describe, expect, it } from 'vitest';
import { mainPoints } from '../src/mainPoints.js';

const filler = (topic: string, lines: number) => Array.from({ length: lines }, (_, n) => `Detail ${n} about ${topic} that a reader rarely needs at once.`).join(' ');
const page = ['# Widget guide', `Widgets keep a machine running. They need oil every week. ${filler('widgets', 12)}`,
  '## Installing', `Install a widget with two screws. ${filler('installing', 30)}`,
  '## Code', '```\n# not a heading\nrun()\n```', 'The code above starts the widget and prints its state.',
  '## Limits', '| Size | Load |\n| --- | --- |\n| 1 | 2 |', `A widget carries at most nine kilograms. ${filler('limits', 5)}`,
  '## Links', '- [One](https://a.example)'].join('\n\n');

describe('main points of a page', () => {
  it('gives the beginning and what each section is about, in the words and order of the page', () => {
    const { text, spans, truncated, captured_length } = mainPoints(page, 1_000);
    expect(text.length).toBeLessThanOrEqual(1_000);
    expect(text.startsWith('# Widget guide\n\nWidgets keep a machine running. They need oil every week.')).toBe(true);
    const order = ['## Installing', 'Install a widget with two screws.', '## Code', 'The code above starts the widget', '## Limits', 'A widget carries at most nine kilograms.', '## Links'];
    expect(order.map(part => text.indexOf(part)).every((at, index, all) => at > 0 && (!index || at > all[index - 1]))).toBe(true);
    expect(text).not.toContain('# not a heading');
    expect(truncated).toBe(true);
    expect(captured_length).toBe(page.length);
    // Offsets point into the stored text, so that the next read can leave these parts out.
    expect(spans.map(span => page.slice(span.start, span.end)).join('\n\n')).toBe(text);
  });

  it('keeps short pages whole and cuts pages without sections at a sentence', () => {
    expect(mainPoints('Short page.', 100)).toMatchObject({ text: 'Short page.', truncated: false });
    expect(mainPoints('', 100)).toMatchObject({ text: '', spans: [], truncated: false });
    const { text } = mainPoints(filler('plain text', 40), 300);
    expect(text.length).toBeLessThanOrEqual(300);
    expect(text.endsWith('.')).toBe(true);
    expect(mainPoints('x'.repeat(5_000), 200).text).toHaveLength(200);
  });

  it('works with a very small budget and with many headings', () => {
    for (const budget of [0, 20, 90]) expect(mainPoints(page, budget).text.length).toBeLessThanOrEqual(budget);
    const many = Array.from({ length: 300 }, (_, n) => `## Part ${n}\n\nPart ${n} explains one thing in a full sentence of text.`).join('\n\n');
    const { text } = mainPoints(many, 2_000);
    expect(text.length).toBeLessThanOrEqual(2_000);
    expect(text).toContain('explains one thing');
  });
});
