/**
 * Model-facing schemas and the untrusted-document format used by offer and claim extraction,
 * plus validation of what comes back. The model only fills these schemas; every locator and
 * excerpt it cites is checked against the stored segments before anything is kept.
 */
import { z } from 'zod';
import type { FieldEvidence, Locator } from '@/db/types';
import type { LlmDocument } from '@/server/providers/llm';
import { sameLocator, squash, type Source, type SourceSegment, type SourceVersion } from './types';

export const LocatorSchema = z.object({
  page: z.number().int().min(1).max(10_000).optional(),
  section: z.string().max(200).optional(),
  line: z.number().int().min(1).max(1_000_000).optional(),
  url: z.string().max(2000).optional(),
  selector: z.string().max(500).optional(),
});

export const EvidenceSchema = z.object({
  sourceVersionId: z.string().max(100),
  locator: LocatorSchema,
  excerpt: z.string().max(600),
});
export type ModelEvidence = z.infer<typeof EvidenceSchema>;

const evidenceList = z.array(EvidenceSchema).max(6);

export const OfferExtractionSchema = z.object({
  title: z.object({ value: z.string().max(200).nullable(), evidence: evidenceList }),
  edition: z.object({ value: z.string().max(60).nullable(), evidence: evidenceList }),
  summary: z.string().max(800),
  audience: z.object({
    value: z.array(z.object({ text: z.string().max(240), isHypothesis: z.boolean() })).max(6),
    evidence: evidenceList,
  }),
  task: z.object({ value: z.string().max(400).nullable(), evidence: evidenceList }),
  contents: z.object({ value: z.array(z.string().max(240)).max(20), evidence: evidenceList }),
  price: z.object({
    value: z.object({ amountMinor: z.number().int().min(0).max(100_000_000), currency: z.string().length(3) }).nullable(),
    evidence: evidenceList,
  }),
  renewalTerms: z.object({ value: z.string().max(300).nullable(), evidence: evidenceList }),
  objections: z.object({ value: z.array(z.string().max(240)).max(8), evidence: evidenceList }),
  brandVoice: z.object({ value: z.string().max(300).nullable(), evidence: evidenceList }),
  checkoutUrl: z.object({ value: z.string().max(2000).nullable(), evidence: evidenceList }),
  allowedPreview: z.object({
    value: z.object({ pages: z.array(z.number().int().min(1).max(10_000)).max(10), note: z.string().max(300) }).nullable(),
    evidence: evidenceList,
  }),
});
export type OfferExtraction = z.infer<typeof OfferExtractionSchema>;

export const CLAIM_KINDS = ['content', 'feature', 'price', 'outcome', 'personal_experience', 'testimonial', 'comparison', 'other'] as const;
export const CLAIM_DISPOSITIONS = ['use', 'show_example', 'remove', 'rewrite', 'needs_review'] as const;

export const ClaimsExtractionSchema = z.object({
  claims: z
    .array(
      z.object({
        statement: z.string().min(1).max(300),
        kind: z.enum(CLAIM_KINDS),
        evidence: evidenceList,
        suggestedDisposition: z.enum(CLAIM_DISPOSITIONS),
        rewriteText: z.string().max(300).nullable(),
        note: z.string().max(300).nullable(),
      }),
    )
    .max(30),
});
export type ClaimsExtraction = z.infer<typeof ClaimsExtractionSchema>;

/* ───────────── document format ───────────── */

/** Marker line that precedes every segment in a document sent to the model. */
export const SEGMENT_MARKER = '@@loc ';

export interface EvidenceSource {
  source: Pick<Source, 'id' | 'label' | 'role' | 'kind' | 'url'>;
  version: Pick<SourceVersion, 'id' | 'versionNo'>;
  segments: Pick<SourceSegment, 'locator' | 'text'>[];
}

/** One untrusted document per source version: each segment preceded by its locator. */
export function toDocuments(items: readonly EvidenceSource[]): LlmDocument[] {
  return items
    .filter((item) => item.segments.length > 0)
    .map((item) => ({
      id: item.version.id,
      label: `${item.source.label} (version ${item.version.versionNo}, ${item.source.role})`,
      text: item.segments.map((s) => `${SEGMENT_MARKER}${JSON.stringify(s.locator)}\n${s.text}`).join('\n\n'),
    }));
}

/** Inverse of `toDocuments` for one document (used by the simulators). */
export function parseDocument(text: string): { locator: Locator; text: string }[] {
  const out: { locator: Locator; text: string }[] = [];
  const blocks = text.split(/\n\n(?=@@loc )/);
  for (const block of blocks) {
    if (!block.startsWith(SEGMENT_MARKER)) continue;
    const newline = block.indexOf('\n');
    const head = newline === -1 ? block : block.slice(0, newline);
    try {
      const locator = JSON.parse(head.slice(SEGMENT_MARKER.length)) as Locator;
      out.push({ locator, text: newline === -1 ? '' : block.slice(newline + 1) });
    } catch {
      // Not a marker we wrote; ignore.
    }
  }
  return out;
}

/* ───────────── validation ───────────── */

export type SegmentIndex = Map<string, Pick<SourceSegment, 'locator' | 'text'>[]>;

/**
 * Keep a cited piece of evidence only if its version exists, its locator names a real
 * segment of that version (all given keys equal), and its excerpt is in that segment's text.
 * Returns the evidence with the segment's full locator, or null.
 */
export function checkEvidence(evidence: ModelEvidence, index: SegmentIndex): FieldEvidence | null {
  const segments = index.get(evidence.sourceVersionId);
  if (!segments) return null;
  const excerpt = squash(evidence.excerpt).replace(/^…|…$/g, '').trim();
  if (excerpt.length < 2) return null;
  const given = Object.fromEntries(Object.entries(evidence.locator).filter(([, v]) => v !== undefined && v !== '')) as Locator;
  if (Object.keys(given).length === 0) return null;
  for (const segment of segments) {
    const loc = segment.locator;
    const matches = (Object.keys(given) as (keyof Locator)[]).every((key) => (loc[key] ?? null) === (given[key] ?? null));
    if (!matches) continue;
    if (squash(segment.text).includes(excerpt)) {
      return { sourceVersionId: evidence.sourceVersionId, locator: loc, excerpt: evidence.excerpt.trim().slice(0, 600) };
    }
  }
  return null;
}

/** All valid evidence of a list, in order, without duplicates. */
export function checkEvidenceList(list: readonly ModelEvidence[], index: SegmentIndex): FieldEvidence[] {
  const out: FieldEvidence[] = [];
  for (const item of list) {
    const ok = checkEvidence(item, index);
    if (ok && !out.some((e) => e.sourceVersionId === ok.sourceVersionId && sameLocator(e.locator, ok.locator))) out.push(ok);
  }
  return out;
}

/** The segment that holds an excerpt, if any (used to build evidence for detected prices). */
export function segmentContaining(index: SegmentIndex, versionId: string, locator: Locator): Pick<SourceSegment, 'locator' | 'text'> | null {
  return index.get(versionId)?.find((s) => sameLocator(s.locator, locator)) ?? null;
}
