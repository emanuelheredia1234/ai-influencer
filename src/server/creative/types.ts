/**
 * Row types, constants and small pure helpers of the creative domain. No database access here.
 */
import type {
  assignments,
  campaigns,
  creatives,
  presenters,
  presenterVersions,
  qualityReviews,
  renders,
  scriptRevisions,
} from '@/db/schema';
import type { CommercialRelationship, CreativeAngle, PresenterArchetype, StoryboardScene, WorkspaceSettings } from '@/db/types';
import { BlockedError } from '@/lib/errors';

export type Presenter = typeof presenters.$inferSelect;
export type PresenterVersion = typeof presenterVersions.$inferSelect;
export type Assignment = typeof assignments.$inferSelect;
export type Campaign = typeof campaigns.$inferSelect;
export type Creative = typeof creatives.$inferSelect;
export type ScriptRevision = typeof scriptRevisions.$inferSelect;
export type Render = typeof renders.$inferSelect;
export type QualityReview = typeof qualityReviews.$inferSelect;

/** Badge on every presenter plate and character card (REQUIREMENTS P3). */
export const FICTIONAL_BADGE = 'FICTIONAL AI HOST';

/** Subject types used with core approvals and holds. */
export const SUBJECT = {
  presenterVersion: 'presenter_version',
  scriptRevision: 'script_revision',
  render: 'render',
  creative: 'creative',
  campaign: 'campaign',
} as const;

export const ANGLE_LABEL: Record<CreativeAngle, string> = {
  product_tour: 'Product tour',
  worked_example: 'Worked example',
  objection: 'Objection',
  custom: 'Custom',
};

/** Letter of the approach in creative codes: A = product tour, B = worked example (REQUIREMENTS C1). */
export const ANGLE_LETTER: Record<CreativeAngle, string> = {
  product_tour: 'A',
  worked_example: 'B',
  objection: 'C',
  custom: 'D',
};

/** "Nora / Character revision 01". */
export function characterRevisionLabel(name: string, revisionNo: number): string {
  return `${name} / Character revision ${String(revisionNo).padStart(2, '0')}`;
}

/** "B03" from the angle and its sequence number within the campaign. */
export function creativeCode(angle: CreativeAngle, n: number): string {
  return `${ANGLE_LETTER[angle]}${String(n).padStart(2, '0')}`;
}

/* ───────────── presenter templates (REQUIREMENTS P2, P3) ───────────── */

export interface PresenterTemplate {
  archetype: Exclude<PresenterArchetype, 'custom'>;
  name: string;
  tagline: string;
  viewerSees: string;
  whenToTest: string;
  appearance: string;
  voiceStyle: string;
  sourceMaterialRule: string;
  continuityCheck: string;
  renderingSettings: Record<string, unknown>;
}

export const PRESENTER_TEMPLATES: readonly PresenterTemplate[] = [
  {
    archetype: 'organizer',
    name: 'Nora',
    tagline: 'The organizer',
    viewerSees: 'Calm narration and one overhead shot that goes from a blank page to a filled weekly plan.',
    whenToTest: 'First choice for a printable product with a visible layout.',
    appearance: 'Adult presenter, dark bob, green sweater, daylight desk. Save front and side references.',
    voiceStyle: 'Warm, concise, practical. Captions and cleared music, or a licensed voice. Avoid personal success stories.',
    sourceMaterialRule:
      'Use a real export of the approved sample page. May highlight a cell; may not invent fields or show the complete paid product.',
    continuityCheck: 'Check face, hands, colors, voice and text against the references. Save the rendering settings.',
    renderingSettings: { shot: 'overhead', crossfadeMs: 400, captions: 'burned-in' },
  },
  {
    archetype: 'explainer',
    name: 'Eli',
    tagline: 'The explainer',
    viewerSees: 'A quick screen recording with labels, a clear cursor and a short summary.',
    whenToTest: 'Use when setup is the main objection, especially for software.',
    appearance: 'Adult presenter shown as a name plate over a screen recording; no face on screen.',
    voiceStyle: 'Clear, step by step, neutral. Captions only unless a licensed voice is approved.',
    sourceMaterialRule: 'Record an authorized account with sample data only. Never show customer records or the paid content in full.',
    continuityCheck: 'Check labels, cursor size and screen text against the references. Save the rendering settings.',
    renderingSettings: { shot: 'screen', crossfadeMs: 300, captions: 'burned-in' },
  },
  {
    archetype: 'skeptic',
    name: 'June',
    tagline: 'The skeptic',
    viewerSees: 'One common buyer question answered with a close-up of the actual product.',
    whenToTest: 'Test after comments reveal a recurring objection.',
    appearance: 'Adult presenter, short gray hair, denim shirt, close-up on the product page.',
    voiceStyle: 'Direct, friendly, questions first. Captions and cleared music. No invented reviews.',
    sourceMaterialRule: 'Answer from the approved claims only. Show the real page that answers the question.',
    continuityCheck: 'Check the question wording, the page shown and the colors against the references.',
    renderingSettings: { shot: 'close-up', crossfadeMs: 400, captions: 'burned-in' },
  },
];

export function templateOf(archetype: PresenterArchetype): PresenterTemplate | null {
  return PRESENTER_TEMPLATES.find((t) => t.archetype === archetype) ?? null;
}

/* ───────────── disclosure (REQUIREMENTS C6, D4) ───────────── */

/** Longest disclosure the video renderer draws in full. */
export const MAX_DISCLOSURE_CHARS = 80;

/**
 * The on-screen disclosure, shown from the first frame: "Ad for Monday Map • AI presenter".
 * An affiliate relationship adds the commission in plain language.
 */
export function disclosureFor(
  settings: Pick<WorkspaceSettings, 'disclosure'>,
  productName: string,
  relationship: CommercialRelationship,
): string {
  const ad = settings.disclosure.adLabelTemplate.replaceAll('{product}', productName).trim();
  const ai = settings.disclosure.aiPresenterLabel.trim();
  const parts = [ad, ai];
  if (relationship === 'affiliate') parts.push('We earn a commission if you buy');
  else if (relationship === 'sponsored') parts.push('Paid partnership');
  const full = parts.join(' • ');
  if (full.length <= MAX_DISCLOSURE_CHARS) return full;
  // A long product name: keep every required part, drop the name.
  const short = ['Ad', ai, ...parts.slice(2)].join(' • ');
  return short.slice(0, MAX_DISCLOSURE_CHARS);
}

/** What a disclosure must contain, as checked before approval. Empty list = complete. */
export function disclosureProblems(
  text: string,
  settings: Pick<WorkspaceSettings, 'disclosure'>,
  relationship: CommercialRelationship,
): string[] {
  const problems: string[] = [];
  const t = text.trim().toLowerCase();
  if (!t) return ['The disclosure label is missing.'];
  if (!/\bad\b/.test(t)) problems.push('The disclosure does not say it is an ad.');
  if (!t.includes(settings.disclosure.aiPresenterLabel.trim().toLowerCase())) {
    problems.push(`The disclosure does not say "${settings.disclosure.aiPresenterLabel}".`);
  }
  if (relationship === 'affiliate' && !t.includes('commission')) {
    problems.push('An affiliate promotion must explain the commission in plain language.');
  }
  if (text.length > MAX_DISCLOSURE_CHARS) problems.push(`The disclosure is longer than ${MAX_DISCLOSURE_CHARS} characters.`);
  return problems;
}

/** "$12", "$12.50", "12 dollars", "USD 12": anything that states a price. */
const PRICE_RE = /(?:[$€£¥]\s?\d)|(?:\d+(?:[.,]\d{1,2})?\s?(?:dollars?|usd|eur|euros?|gbp|bucks)\b)|(?:\b(?:usd|eur|gbp)\s?\d)/i;

export function statesPrice(text: string | null | undefined): boolean {
  return Boolean(text && PRICE_RE.test(text));
}

/**
 * Every text a scene puts in front of the viewer: the spoken line or caption, the on-screen
 * text, and what the renderer draws on the sample (handwriting, the highlight label). Gates
 * that look at what a video says (price, personal experience) read all of them.
 */
export function sceneTexts(scene: Pick<StoryboardScene, 'line' | 'onScreen' | 'visual'>): string[] {
  return [
    scene.line,
    scene.onScreen,
    ...(scene.visual.handwriting ?? []).map((h) => h.text),
    ...(scene.visual.highlight?.label ? [scene.visual.highlight.label] : []),
  ].filter((t): t is string => typeof t === 'string' && t.length > 0);
}

/** True when anything the scene shows or says states a price. */
export function sceneStatesPrice(scene: Pick<StoryboardScene, 'line' | 'onScreen' | 'visual'>): boolean {
  return sceneTexts(scene).some((t) => statesPrice(t));
}

/**
 * Paid or outward work (drafts, renders, export packages) only for a campaign that is still
 * open. A paused campaign spends nothing until the owner resumes it; a completed or archived
 * one is closed for good.
 */
export function assertCampaignOpen(campaign: Pick<Campaign, 'code' | 'status'>, action: string): void {
  if (campaign.status === 'paused') {
    throw new BlockedError('paused', `Campaign ${campaign.code} is paused. Resume it before you ${action}.`, { campaignStatus: campaign.status });
  }
  if (campaign.status === 'completed' || campaign.status === 'archived') {
    throw new BlockedError('campaign_closed', `Campaign ${campaign.code} is ${campaign.status}. Start a new campaign to ${action}.`, { campaignStatus: campaign.status });
  }
}
