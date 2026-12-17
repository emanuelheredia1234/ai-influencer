/**
 * Shared JSON shapes and string unions stored in the database.
 * This file is the data contract between domains: change it deliberately.
 */

export type Role = 'owner' | 'editor' | 'viewer';

/** How a number on the dashboard was obtained (REQUIREMENTS A6). */
export type EvidenceLabel = 'observed' | 'self_reported' | 'modeled' | 'unknown';

/** Where in a source a fact was found (page, section or timestamp). */
export interface Locator {
  page?: number;
  section?: string;
  selector?: string;
  line?: number;
  timestampMs?: number;
  url?: string;
}

export type ConsentMode = 'opt_in' | 'opt_out';
export type ConsentState = 'granted' | 'declined' | 'unset';

export interface RetentionRules {
  clicksDays: number;
  eventsDays: number;
  sessionsDays: number;
  customerEmailDays: number;
  paymentPayloadDays: number;
}

export interface WorkspaceSettings {
  currency: string;
  timezone: string;
  consentMode: ConsentMode;
  attributionWindowDays: number;
  attributionRuleVersion: string;
  /** Assumed processing fee per paid order, used (and labeled "modeled") until the provider reports the real fee. */
  assumedFeeMinorPerOrder: number;
  /** Estimated maximum cost reserved per finished clip before a render starts. */
  assumedClipCostMinor: number;
  /** Fixed monthly tools commitment counted against the operating limit. */
  sharedToolsMinorPerMonth: number;
  /** Hard monthly ceiling on costs the app can authorize. */
  monthlyCapMinor: number;
  noAds: boolean;
  downloadLinkTtlMinutes: number;
  retention: RetentionRules;
  /** Approved public hosts for page imports. Empty = any public host (still SSRF-guarded). */
  allowedImportHosts: string[];
  disclosure: { adLabelTemplate: string; aiPresenterLabel: string };
  /**
   * Realistic AI presenter (owner only). Absent on workspaces that never set it: the creative
   * domain applies the defaults (`presenterVideoSettings`), so existing workspaces need no change.
   */
  presenterVideo?: Partial<PresenterVideoSettings>;
}

/** Owner settings for generated presenter clips (presenter-video design §13). */
export interface PresenterVideoSettings {
  /** Paid attempts per presenter shot before the owner must change the shot. Default 2. */
  maxAttemptsPerShot: number;
  /** Delete the provider's copy of a request once its output is stored here. Default true. */
  deleteProviderCopies: boolean;
  /** What composing a video with generated clips costs (local FFmpeg: no bill). Default 0. */
  localRenderCostMinor: number;
  /** Units of the workspace currency per US dollar; required when the currency is not USD. */
  usdRate: number | null;
}

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettings = {
  currency: 'USD',
  timezone: 'America/Denver',
  consentMode: 'opt_out',
  attributionWindowDays: 7,
  attributionRuleVersion: 'last-click-7d.v1',
  assumedFeeMinorPerOrder: 65,
  assumedClipCostMinor: 250,
  sharedToolsMinorPerMonth: 3000,
  monthlyCapMinor: 9900,
  noAds: true,
  downloadLinkTtlMinutes: 60,
  retention: {
    clicksDays: 400,
    eventsDays: 400,
    sessionsDays: 400,
    customerEmailDays: 730,
    paymentPayloadDays: 400,
  },
  allowedImportHosts: [],
  disclosure: { adLabelTemplate: 'Ad for {product}', aiPresenterLabel: 'AI presenter' },
};

/* ───────────────────────── evidence ───────────────────────── */

export type ProductMode = 'promotion' | 'creation';
export type ProductKind = 'document' | 'software' | 'physical' | 'affiliate' | 'concept';
export type CommercialRelationship = 'seller_owned' | 'affiliate' | 'sponsored' | 'none';
export type ProductHealth = 'current' | 'changed' | 'failed' | 'overdue';

export type ClaimKind =
  | 'content'
  | 'feature'
  | 'price'
  | 'outcome'
  | 'personal_experience'
  | 'testimonial'
  | 'comparison'
  | 'other';

export type ClaimDisposition =
  | 'use'
  | 'show_example'
  | 'remove'
  | 'rewrite'
  | 'needs_review';

export interface AudienceNote {
  text: string;
  /** Audience assumptions are hypotheses until evidence exists (REQUIREMENTS E2). */
  isHypothesis: boolean;
}

export interface FieldEvidence {
  sourceVersionId: string;
  locator: Locator;
  excerpt: string;
}

export interface AllowedPreview {
  /** Page numbers of the paid file that may appear in public renders. */
  pages: number[];
  assetIds: string[];
  note?: string;
}

export interface ConflictValue {
  label: string;
  value: string;
  sourceVersionId?: string;
  locator?: Locator;
  excerpt?: string;
}

export interface InjectionFlag {
  locator: Locator;
  excerpt: string;
  pattern: string;
}

export interface DetectedPrice {
  amountMinor: number;
  currency: string;
  locator: Locator;
  excerpt: string;
  confidence: 'high' | 'medium' | 'low';
}

/* ───────────────────────── creative ───────────────────────── */

export type PrimaryOutcome = 'sales' | 'subscriptions' | 'leads' | 'traffic' | 'awareness';
export type CreativeAngle = 'product_tour' | 'worked_example' | 'objection' | 'custom';
export type PresenterArchetype = 'organizer' | 'explainer' | 'skeptic' | 'custom';

export interface RelRect {
  /** All values are fractions (0..1) of the source image. */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** How a generated presenter shot is framed and what the presenter does (enumerated: no free text). */
export interface PresenterShotDirection {
  framing: 'close_up' | 'medium' | 'medium_wide';
  camera: 'static' | 'slow_push_in';
  action: 'talks_to_camera' | 'nods' | 'gestures_down' | 'smiles';
  /** `lip_sync`: the presenter speaks the scene's line. `silent`: the captions carry it. */
  speech: 'lip_sync' | 'silent';
}

export interface StoryboardScene {
  id: string;
  startMs: number;
  endMs: number;
  /** What appears on screen (human description). */
  onScreen: string;
  /** Spoken line or caption. */
  line: string;
  visual: {
    /**
     * `presenter_shot`: a generated clip of the realistic presenter (hook and call to action
     * only, at most two per video, 2–8 s). `presenter_card`: the captions-only name card.
     */
    kind: 'sample_page' | 'title_card' | 'offer_card' | 'screen_capture' | 'presenter_card' | 'presenter_shot';
    /** Must reference an asset that is approved for public renders. */
    assetId?: string;
    page?: number;
    crop?: RelRect;
    highlight?: RelRect & { label?: string };
    handwriting?: { text: string; x: number; y: number }[];
    zoom?: 'in' | 'out' | 'none';
    /** Only on `presenter_shot` scenes. */
    presenter?: PresenterShotDirection;
  };
  /** Claims this scene relies on. Every referenced claim must be approved. */
  claimIds: string[];
  /** True when the line or card states the price (blocked while price copy is suppressed). */
  showsPrice?: boolean;
  /**
   * The approved line spoken in the presenter's voice (a private `voice_line` asset, 48 kHz WAV).
   * Part of the revision's content hash: the owner approves the exact audio with the script.
   */
  voiceLine?: { assetId: string; sha256: string; durationMs: number };
}

/** One week of the four-week pilot (REQUIREMENTS K1): how many of each approach to publish. */
export interface PilotWeek {
  week: number;
  name: string;
  /** ISO dates (inclusive). */
  startsOn: string;
  endsOn: string;
  productTours: number;
  workedExamples: number;
  note: string;
}

export interface CampaignPlan {
  priorities: { title: string; reason: string; estimatedCostMinor: number }[];
  costCeilingMinor: number;
  reason: string;
  stopDate: string;
  /** The week-by-week pilot (K1). Absent on plans written before it existed. */
  weeks?: PilotWeek[];
  /**
   * When the offer's reporting window closes (K1, I1): the stop date plus the click
   * (attribution) period, so late buyers are still credited. Refunds after it are refreshed.
   */
  reportingWindowClosesOn?: string;
}

export interface ChecklistItem {
  key: string;
  label: string;
  status: 'pending' | 'pass' | 'fail' | 'na';
  note?: string;
  automated?: boolean;
  /** Files the reviewer compares (approved reference thumbnails beside clip stills). */
  evidence?: { assetIds: string[] };
}

/* ───────────────────────── distribution ───────────────────────── */

export type Channel = 'tiktok' | 'instagram' | 'youtube' | 'owned_web' | 'email';

export interface PublicationDisclosure {
  /** Fictional / AI presenter disclosed on the platform and on screen. */
  aiGenerated: boolean;
  /** Commercial relationship disclosed (own brand or paid partnership). */
  commercial: 'own_brand' | 'paid_partnership' | 'affiliate' | 'none';
  onScreenLabel: string;
  affiliateExplanation?: string;
}

export interface AccountCapabilities {
  /** Direct publishing is enabled only after a proven test on this account (REQUIREMENTS D1). */
  directPublish?: { provenAt: string; publicationId: string; verifiedBy: string };
  scheduling?: { provenAt: string; publicationId: string };
  lastTest?: { at: string; ok: boolean; note?: string };
}

/* ───────────────────────── traffic ───────────────────────── */

export interface UtmFields {
  source: string;
  medium: string;
  campaign: string;
  content?: string;
}

export interface LandingContent {
  headline: string;
  subhead?: string;
  /** Section order. The page test compares orders of sample and headline (REQUIREMENTS X2). */
  order: ('headline' | 'sample' | 'contents' | 'cta' | 'faq')[];
  bullets: { text: string; claimId?: string }[];
  sampleAssetIds: string[];
  sampleCaption?: string;
  ctaLabel: string;
  showPrice: boolean;
  deliveryNote?: string;
  faq: { q: string; a: string; claimId?: string }[];
}

export interface ExperimentResult {
  control: { exposures: number; orders: number; rate: number };
  variant: { exposures: number; orders: number; rate: number };
  absoluteDiff: number;
  ci95: [number, number];
  pValue: number;
  refunds: { control: number; variant: number };
  pageErrors: { control: number; variant: number };
  computedAt: string;
}

/* ───────────────────────── operations ───────────────────────── */

export type WorkflowName =
  | 'coordinator'
  | 'product_research'
  | 'creative'
  | 'distribution'
  | 'measurement'
  | 'quality'
  | 'commerce'
  | 'security'
  | 'system';

export type ActorType = 'user' | 'system' | 'ai' | 'webhook' | 'public';

export type JobCategory = 'marketing' | 'essential';

export type AttentionKind = 'held' | 'review' | 'done' | 'info';
