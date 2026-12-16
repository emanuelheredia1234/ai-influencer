/**
 * Shapes of the operations domain: campaign preview runs (REQUIREMENTS W1, S1–S6), the owner
 * queue (Q1–Q4) and the weekly review (K2, Q4).
 */
import type { previewRuns, PreviewStepRecord } from '@/db/schema';
import type { CampaignPlan } from '@/db/types';

export type PreviewRunRow = typeof previewRuns.$inferSelect;
export type PreviewStepKey = PreviewStepRecord['key'];
export type PreviewStepState = PreviewStepRecord['state'];
export type PreviewReason = PreviewStepRecord['reasons'][number];
export type { PreviewStepRecord };

/** The specialist steps the coordinator runs, in order (REQUIREMENTS W1). */
export const PREVIEW_STEPS: readonly { key: PreviewStepKey; label: string; workflow: string; does: string }[] = [
  {
    key: 'research',
    label: 'Product research',
    workflow: 'product_research',
    does: 'Reads the sources, builds the sourced offer and the claim register, and checks the price against checkout.',
  },
  {
    key: 'plan',
    label: 'Plan and cost ceiling',
    workflow: 'coordinator',
    does: 'Sets a prioritized plan with a cost ceiling, a reason and a stop date.',
  },
  {
    key: 'creative',
    label: 'Presenter and drafts',
    workflow: 'creative',
    does: 'Chooses or proposes a presenter and drafts one product tour and one worked example.',
  },
  {
    key: 'distribution',
    label: 'Distribution plan',
    workflow: 'distribution',
    does: 'Applies the channel rules: export first, direct publishing only where access is proven.',
  },
  {
    key: 'measurement',
    label: 'Measurement plan',
    workflow: 'measurement',
    does: 'Says what can be measured with the connected destination, and what stays unknown.',
  },
];

export const STEP_LABEL: Record<PreviewStepKey, string> = Object.fromEntries(PREVIEW_STEPS.map((s) => [s.key, s.label])) as Record<
  PreviewStepKey,
  string
>;

/** The coordinator's plan as stored on the run: the campaign plan plus the one-line summary. */
export interface PreviewPlan extends CampaignPlan {
  summary: string;
  currency: string;
  /** How the ceiling was set, in a sentence (code, not the model). */
  ceilingBasis: string;
  /** True when the plan text came from the model; false when the code wrote it. */
  modelText: boolean;
}

export interface PreviewRunView {
  id: string;
  status: PreviewRunRow['status'];
  productId: string;
  productName: string | null;
  offerVersionId: string | null;
  campaignId: string | null;
  campaignCode: string | null;
  presenterChoice: string;
  primaryOutcome: string;
  budgetCapMinor: number | null;
  name: string | null;
  currentStep: PreviewStepKey | null;
  steps: (PreviewStepRecord & { label: string; does: string })[];
  plan: PreviewPlan | null;
  stopReason: string | null;
  /** True when the run can be picked up again (cancelled by a pause, or stopped for a person). */
  canResume: boolean;
  /** True while a coordinator job is queued or running. */
  inProgress: boolean;
  isDemo: boolean;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}

/** Input of `startCampaignPreview`. */
export interface StartPreviewInput {
  productId: string;
  offerVersionId: string;
  /** A presenter version id, `template:organizer|explainer|skeptic`, or `propose`. */
  presenterChoice: string;
  primaryOutcome: 'sales' | 'subscriptions' | 'leads' | 'traffic' | 'awareness';
  budgetCapMinor?: number | null;
  name?: string | null;
}
