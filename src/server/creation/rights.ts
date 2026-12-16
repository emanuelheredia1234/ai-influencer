/**
 * Sources and rights check of a draft sample (REQUIREMENTS N3: "sources and rights checked").
 *
 * The sample must be the seller's own material: no quoted or attributed statements, no
 * customer testimonials, no text marked as copied, no trademarks or brand names. The model is
 * told this, but its answer is untrusted, so code scans every text of the draft. Pure and
 * deterministic: no database, no clock, no model. Only the kinds of finding are returned, with
 * a short excerpt for the activity log, never personal data (that check runs separately).
 */

export type RightsFindingKind = 'quotation' | 'attribution' | 'copied' | 'testimonial' | 'trademark' | 'brand' | 'website';

export interface RightsFinding {
  kind: RightsFindingKind;
  excerpt: string;
}

/** Brands of paint and home-improvement retailers likely in the painting example; any match is third-party material. */
const KNOWN_BRANDS = [
  'sherwin-williams', 'sherwin williams', 'benjamin moore', 'behr', 'valspar', 'dulux', 'glidden', 'ppg', 'farrow & ball',
  'farrow and ball', 'rust-oleum', 'kilz', 'zinsser', 'home depot', "lowe's", 'lowes', 'b&q', 'menards', 'ace hardware',
];

const PATTERNS: { kind: RightsFindingKind; re: RegExp }[] = [
  // A quoted passage of several words: “…”, "…", «…».
  { kind: 'quotation', re: /["“”„«»][^"“”„«»\n]*\s[^"“”„«»\n]*["“”„«»]/u },
  { kind: 'attribution', re: /\b(?:according to|as [\p{L}\-]+(?: [\p{L}\-]+)? (?:puts|says|said|states|writes) it|(?:he|she|they|one|a|the) [\p{L} ]{0,30}\b(?:said|wrote)\b|quoted|courtesy of|cited from)\b|\bsource:/iu },
  { kind: 'copied', re: /\b(?:copied|reproduced|excerpted|adapted) from\b|\bexcerpt\b|\bcopyright\b|\ball rights reserved\b/i },
  { kind: 'testimonial', re: /\b(?:testimonial|review(?:er)?s? (?:say|said)|(?:happy|satisfied|real) (?:customer|client|user)s?|five[- ]star|5[- ]star)\b/i },
  { kind: 'trademark', re: /[™®©]|\(tm\)/i },
  // Capitalised hyphenated compounds ("Sherwin-Williams") and company suffixes read as a brand.
  { kind: 'brand', re: /\b\p{Lu}\p{Ll}+-\p{Lu}\p{Ll}+\b|\b(?:Inc|LLC|Ltd|GmbH|Corp|Co)\.?(?=\s|$|[,.;])/u },
  { kind: 'website', re: /\b[\w-]+\.(?:com|net|org|co|io|shop|store)\b/i },
];

function excerptAround(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 20);
  const end = Math.min(text.length, index + length + 20);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`.slice(0, 120);
}

/** Every finding in these texts; empty when the draft reads as the seller's own material. */
export function scanSourcesAndRights(texts: readonly string[]): RightsFinding[] {
  const findings: RightsFinding[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const { kind, re } of PATTERNS) {
      const m = re.exec(text);
      if (m) findings.push({ kind, excerpt: excerptAround(text, m.index, m[0].length) });
    }
    const lower = text.toLowerCase();
    for (const brand of KNOWN_BRANDS) {
      const at = new RegExp(`(?<![\\p{L}])${brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}])`, 'u').exec(lower);
      if (at) findings.push({ kind: 'brand', excerpt: excerptAround(text, at.index, brand.length) });
    }
  }
  return findings;
}

/** The wording recorded with a sample that passed the scan: what was checked, not a blanket promise. */
export function sourcesCheckedText(): string {
  return (
    'Checked by the studio: no quoted or attributed statements, customer testimonials, copied passages, ' +
    'trademarks, brand names or websites found in the sample text; every example number is stated in the sample and recomputed.'
  );
}

export function rightsCheckedText(sellerName: string): string {
  return (
    `Written for ${sellerName} as an original worksheet; no third-party files or images are embedded. ` +
    'The owner confirms terms and delivery before anything is sold.'
  );
}
