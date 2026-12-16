import { z } from 'zod';
import type { concepts, demandSignals, requestEvidence, requestThemes, signups } from '@/db/schema';

export type Concept = typeof concepts.$inferSelect;
export type RequestTheme = typeof requestThemes.$inferSelect;
export type RequestEvidence = typeof requestEvidence.$inferSelect;
export type DemandSignal = typeof demandSignals.$inferSelect;
export type Signup = typeof signups.$inferSelect;

export type RequestKind = RequestEvidence['kind'];
export type DemandKind = DemandSignal['kind'];
export type ConceptRoute = 'worksheet' | 'software';

export const REQUEST_KINDS = ['comment', 'support', 'survey', 'interview'] as const satisfies readonly RequestKind[];
export const DEMAND_KINDS = ['sample_open', 'signup', 'full_request', 'interview', 'stopped_halfway'] as const satisfies readonly DemandKind[];

export const REQUEST_KIND_LABEL: Record<RequestKind, string> = {
  comment: 'Comment',
  support: 'Support question',
  survey: 'Survey response',
  interview: 'Interview',
};

export const DEMAND_KIND_LABEL: Record<DemandKind, string> = {
  sample_open: 'Sample opens',
  signup: 'Voluntary sign-ups',
  full_request: 'Requests for the full product',
  interview: 'Interviews',
  stopped_halfway: 'Stopped halfway',
};

/** The card's fixed reminder (REQUIREMENTS N6). */
export const NO_CHECKOUT_NOTE = 'No checkout until terms and delivery are reviewed.';

/** Wording of the voluntary sign-up on the private sample page. */
export const SIGNUP_CONSENT_TEXT =
  'Email me about this product when it is ready. My email is used for nothing else, and I can ask to be removed at any time.';

/** What a waitlist is worth in sales figures: nothing (REQUIREMENTS N4). */
export const WAITLIST_REVENUE_NOTE = 'Waitlist sign-ups earn no revenue and never appear in sales figures.';

/**
 * The software route (REQUIREMENTS N7, L2 "PaintPro Estimator"): an authorized demo project with
 * sample data, and trial activation measured independently from subscriptions. Data only: the
 * measurement domain reads it; nothing here counts a trial as a sale.
 */
export const SOFTWARE_MEASUREMENT = {
  route: 'software',
  demo: 'Authorized demo project with sample data only; no customer accounts are accessed.',
  activationEvent: 'trial_activated',
  activationCountsAsRevenue: false,
  subscriptionEvent: 'subscription_paid',
  rule: 'Trial activation is measured separately from subscriptions: a trial task completed is never counted as a first subscription payment.',
} as const;

/* ───────────── model output schemas (validated on our side) ───────────── */

export const ThemesAnswerSchema = z.object({
  themes: z
    .array(
      z.object({
        task: z.string().min(3).max(160),
        summary: z.string().max(600),
        evidenceIds: z.array(z.string().max(64)).max(500),
      }),
    )
    .max(20),
});
export type ThemesAnswer = z.infer<typeof ThemesAnswerSchema>;

export const ConceptAnswerSchema = z.object({
  title: z.string().min(3).max(120),
  problem: z.string().min(3).max(800),
  missingFeature: z.string().max(600),
  sampleQuestion: z.string().min(3).max(400),
  plannedSample: z.string().min(3).max(600),
  decisionRule: z.string().min(3).max(600),
});
export type ConceptAnswer = z.infer<typeof ConceptAnswerSchema>;

export const SampleAnswerSchema = z.object({
  title: z.string().min(3).max(120),
  intro: z.string().max(600),
  instructions: z.array(z.string().min(3).max(300)).min(1).max(10),
  fields: z
    .array(z.object({ label: z.string().min(1).max(80), unit: z.string().max(20), hint: z.string().max(160) }))
    .min(1)
    .max(16),
  example: z.object({
    description: z.string().min(3).max(400),
    steps: z
      .array(z.object({ label: z.string().min(1).max(120), expression: z.string().min(1).max(200), result: z.number(), unit: z.string().max(20) }))
      .min(1)
      .max(12),
  }),
});
export type SampleAnswer = z.infer<typeof SampleAnswerSchema>;

/** What a built sample stores in its asset's `meta.sample` and the public page renders. */
export interface SampleContent extends SampleAnswer {
  route: ConceptRoute;
  /** Every example step recomputed by code (see arithmetic.ts). */
  verifiedSteps: number;
}

export interface SampleChecklist {
  examplesVerified: boolean;
  personalData: 'none_found';
  /** Quotes, attributions, testimonials, copied text, trademarks, brands, websites (see rights.ts). Absent on samples built before the scan. */
  thirdPartyMaterial?: 'none_found';
  sources: string;
  rights: string;
  checkedAt: string;
}
