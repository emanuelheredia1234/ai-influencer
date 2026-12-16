import { describe, expect, it } from 'vitest';
import { checkStep, evaluateArithmetic, parseRequestCsv, redactText, splitPasted } from '@/server/creation';

describe('creation: redaction before storage (N1)', () => {
  it('removes emails, phone numbers, links and handles', () => {
    const r = redactText('Mail me at jo.smith+paint@example.co.uk or call 555-201-3344 / +1 (415) 555 0199, see https://myblog.example/x and @jo_paints');
    expect(r.text).not.toMatch(/example\.co\.uk|201-3344|555 0199|myblog|jo_paints/);
    expect(r.text).toContain('[email]');
    expect(r.text).toContain('[phone]');
    expect(r.text).toContain('[link]');
    expect(r.text).toContain('[handle]');
    expect(r.removed.email).toBe(1);
    expect(r.removed.phone).toBe(2);
  });

  it('removes names introduced by a phrase, sign-offs, titles, relations and common first names', () => {
    const cases: [string, RegExp][] = [
      ["Hi, I'm Maria Lopez and I paint houses.", /Maria|Lopez/],
      ['My name is Sam Okafor, quick question.', /Sam|Okafor/],
      ['Thanks, Sam', /Sam/],
      ['I bought too much paint. - Tom', /Tom/],
      ['Mrs. Henderson asked for a quote.', /Henderson/],
      ['My husband Raul measured the walls.', /Raul/],
      ['Jennifer Wu said the worksheet helped.', /Jennifer|Wu\b/],
    ];
    for (const [input, leaked] of cases) {
      const r = redactText(input);
      expect(r.text, input).not.toMatch(leaked);
      expect(r.text, input).toContain('[name]');
      expect(r.removed.name, input).toBeGreaterThan(0);
    }
  });

  it('removes a supplied author name wherever it appears', () => {
    const r = redactText('Okafor here. okafor family needs 3 rooms painted.', { knownNames: ['Sam Okafor'] });
    expect(r.text).not.toMatch(/okafor/i);
    expect(r.removed.name).toBe(2);
  });

  it('keeps measurements, prices, dates and ordinary capitalised words', () => {
    const input = 'Is 350 sq ft per gallon right for a 12 x 14 room? I paid $45.99 on 2026-11-03. Will Monday work? Paint Pro and Home Depot sell it.';
    const r = redactText(input);
    expect(r.text).toBe(input);
    expect(r.changed).toBe(false);
  });

  it('is deterministic', () => {
    const input = "I'm Maria, call 555-201-3344.";
    expect(redactText(input)).toEqual(redactText(input));
  });
});

describe('creation: import parsing', () => {
  it('splits pasted text on blank lines, else on lines', () => {
    expect(splitPasted('one\ntwo\n\n')).toEqual(['one', 'two']);
    expect(splitPasted('first line\nsame item\n\nsecond item')).toEqual(['first line\nsame item', 'second item']);
  });

  it('reads a CSV export with source, permission and author columns', () => {
    const items = parseRequestCsv('Name,Text,Type,Source,Permitted\nMaria Lopez,"How much paint, roughly?",survey,Survey,yes\nTom,Do you ship?,comment,Email,no\n');
    expect(items).toEqual([
      { text: 'How much paint, roughly?', kind: 'survey', sourceLabel: 'Survey', permitted: true, name: 'Maria Lopez' },
      { text: 'Do you ship?', kind: 'comment', sourceLabel: 'Email', permitted: false, name: 'Tom' },
    ]);
    expect(() => parseRequestCsv('a,b\n1,2')).toThrow(/text/);
  });
});

describe('creation: example arithmetic is checked by code (N3)', () => {
  it('evaluates numbers, operators, parentheses and rounding only', () => {
    expect(evaluateArithmetic('2 * (12 + 14)')).toBe(52);
    expect(evaluateArithmetic('3 × 7 + 2 * (3 * 5)')).toBe(51);
    expect(evaluateArithmetic('ceil(365 * 2 / 350)')).toBe(3);
    expect(() => evaluateArithmetic('process.exit(1)')).toThrow();
    expect(() => evaluateArithmetic('1 / 0')).toThrow();
    expect(checkStep('365 * 2 / 350', 2.09).ok).toBe(true);
    expect(checkStep('365 * 2 / 350', 2.5)).toMatchObject({ ok: false, computed: 2.09 });
  });
});
