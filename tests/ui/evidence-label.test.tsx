import { describe, expect, it } from 'vitest';
import { EVIDENCE_LABELS, EvidenceLabel } from '@/ui';
import { html } from './render';

describe('EvidenceLabel', () => {
  it('uses the four words of the blueprint', () => {
    expect(html(<EvidenceLabel kind="observed" />)).toContain('>Observed<');
    expect(html(<EvidenceLabel kind="self_reported" />)).toContain('>Self-reported<');
    expect(html(<EvidenceLabel kind="modeled" />)).toContain('>Modeled<');
    expect(html(<EvidenceLabel kind="unknown" />)).toContain('>Unknown<');
    expect(Object.keys(EVIDENCE_LABELS).sort()).toEqual(['modeled', 'observed', 'self_reported', 'unknown']);
  });

  it('accepts the hyphenated spelling', () => {
    const out = html(<EvidenceLabel kind="self-reported" />);
    expect(out).toContain('data-evidence="self_reported"');
    expect(out).toContain('>Self-reported<');
  });

  it('never vouches for a number it knows nothing about', () => {
    for (const kind of [null, undefined, 'verified' as never]) {
      const out = html(<EvidenceLabel kind={kind} />);
      expect(out).toContain('data-evidence="unknown"');
      expect(out).toContain('>Unknown<');
    }
  });

  it('carries the meaning for hover and for screen readers', () => {
    const out = html(<EvidenceLabel kind="modeled" />);
    expect(out).toContain(`title="${EVIDENCE_LABELS.modeled.meaning}"`);
    expect(out).toContain(`<span class="sr-only">: ${EVIDENCE_LABELS.modeled.meaning}</span>`);
  });

  it('can spell the meaning out', () => {
    const out = html(<EvidenceLabel kind="self_reported" explain />);
    expect(out).toContain('This app could not check it.');
    expect(out).not.toContain('sr-only');
  });

  it('says in each meaning what the label does and does not claim', () => {
    expect(EVIDENCE_LABELS.observed.meaning).toMatch(/recorded by this app/i);
    expect(EVIDENCE_LABELS.self_reported.meaning).toMatch(/could not check/i);
    expect(EVIDENCE_LABELS.modeled.meaning).toMatch(/estimated/i);
    expect(EVIDENCE_LABELS.unknown.meaning).toMatch(/left blank/i);
  });

  it('distinguishes the kinds by mark as well as by color', () => {
    const marks = (['observed', 'self_reported', 'modeled', 'unknown'] as const).map((kind) => {
      const out = html(<EvidenceLabel kind={kind} />);
      return out.match(/aria-hidden="true" class="([^"]+)"/)![1]!;
    });
    expect(new Set(marks).size).toBe(4);
    expect(marks[2]).toContain('border-dashed');
  });
});
