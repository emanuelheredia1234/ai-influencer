import { describe, expect, it } from 'vitest';
import { BLANK, Money, moneyText, minorToInputValue } from '@/ui';
import { html } from './render';

describe('Money', () => {
  it('formats integer minor units', () => {
    expect(html(<Money minor={13230} />)).toContain('$132.30');
    expect(html(<Money minor={1800} currency="JPY" />)).toContain('¥1,800');
  });

  it('shows an em dash, never 0, when the value is missing', () => {
    for (const missing of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const out = html(<Money minor={missing} />);
      expect(out).toContain(BLANK);
      expect(out).not.toMatch(/\d/);
      expect(out).toContain('data-missing="true"');
    }
  });

  it('gives the missing value a spoken explanation', () => {
    const out = html(<Money minor={null} missingLabel="No order feed connected" />);
    expect(out).toContain('title="No order feed connected"');
    expect(out).toContain('<span class="sr-only">No order feed connected</span>');
  });

  it('treats zero as a value, not as missing', () => {
    const out = html(<Money minor={0} />);
    expect(out).toContain('$0.00');
    expect(out).not.toContain(BLANK);
    expect(out).not.toContain('data-missing');
  });

  it('marks refunds with a minus and differences with a sign on request', () => {
    expect(html(<Money minor={-1200} />)).toContain('−$12.00');
    expect(html(<Money minor={1245} sign="always" />)).toContain('+$12.45');
  });

  it('moneyText is the same rule as text', () => {
    expect(moneyText(null)).toBe('—');
    expect(moneyText(undefined)).toBe('—');
    expect(moneyText(0)).toBe('$0.00');
    expect(moneyText(990, 'USD')).toBe('$9.90');
  });
});

describe('minorToInputValue', () => {
  it('turns minor units into the plain amount a MoneyField starts with, without floats', () => {
    expect(minorToInputValue(1200)).toBe('12.00');
    expect(minorToInputValue(5)).toBe('0.05');
    expect(minorToInputValue(13230)).toBe('132.30');
    expect(minorToInputValue(1800, 'JPY')).toBe('1800');
    expect(minorToInputValue(-250)).toBe('-2.50');
    expect(minorToInputValue(null)).toBe('');
    expect(minorToInputValue(undefined)).toBe('');
  });
});
