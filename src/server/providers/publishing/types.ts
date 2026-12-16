/**
 * Publishing provider contract (ARCHITECTURE §7, REQUIREMENTS D1–D5). Video publishing goes
 * through Upload-Post (owner decision, D5); the simulator stands in with no key and always in
 * demo workspaces.
 *
 * This layer gives the distribution domain exact building blocks; it does not own
 * publications. In particular it never retries an upload on its own: a timeout or a lost
 * connection after sending surfaces as `PublishingError.outcomeUnknown = true`, and the caller
 * reconciles (`getStatus` by request id, then `findByExternalId`) before anything is re-sent
 * with the SAME request id (REQUIREMENTS D3, F5).
 */
import { AppError } from '@/lib/errors';

export type PublishPlatform = 'tiktok' | 'instagram' | 'youtube';
export const PUBLISH_PLATFORMS: readonly PublishPlatform[] = ['tiktok', 'instagram', 'youtube'];

export type PublishingProviderId = 'upload_post' | 'simulator';

export interface SocialAccount {
  platform: string;
  /** The platform's own account id (IG user id, YouTube channel id, TikTok open_id). Stable across reconnects. */
  accountId: string;
  handle: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  /** The token is dead: publishing is rejected until the owner reconnects. */
  reauthRequired: boolean;
  /** Open list (today only TikTok reports one). */
  capabilities: string[];
}

export interface Profile {
  /** Upload-Post profile username; the `user` of every upload. Cannot be renamed. */
  username: string;
  displayName: string | null;
  createdAt: Date | null;
  /** Connected accounts only. */
  accounts: SocialAccount[];
}

export interface UsageInfo {
  used: number | null;
  limit: number | null;
  remaining: number | null;
  unlimited: boolean;
  resetsAt: Date | null;
}

export interface ValidateResult {
  ok: boolean;
  plan?: string;
  usage?: UsageInfo;
  /** TikTok posting needs a paid Upload-Post plan. */
  canTikTok?: boolean;
  /** One plain sentence for the owner. */
  detail: string;
  errorCode?: PublishingErrorCode;
}

export interface ConnectUrl {
  url: string;
  expiresAt: Date;
}

export type BrandedContent = 'none' | 'own_brand' | 'paid_partnership';

export interface TikTokOptions {
  /** Caption override (`tiktok_title`). */
  title?: string;
  privacyLevel?: 'PUBLIC_TO_EVERYONE' | 'MUTUAL_FOLLOW_FRIENDS' | 'FOLLOWER_OF_CREATOR' | 'SELF_ONLY';
  /** MEDIA_UPLOAD sends to the TikTok inbox; such drafts carry no caption, privacy or disclosure. */
  postMode?: 'DIRECT_POST' | 'MEDIA_UPLOAD';
  disableComment?: boolean;
  disableDuet?: boolean;
  disableStitch?: boolean;
  coverTimestampMs?: number;
  /** Fail instead of silently delivering to the inbox when TikTok's daily cap is hit. */
  disableInboxFallback?: boolean;
  /** For access tests: `private` (SELF_ONLY, default) or `draft` (inbox). */
  accessTestMode?: 'private' | 'draft';
}

export interface InstagramOptions {
  /** The Reel caption (`instagram_description`). */
  caption?: string;
  mediaType?: 'REELS' | 'STORIES';
  shareToFeed?: boolean;
  coverUrl?: string;
  thumbOffsetMs?: number;
  firstComment?: string;
}

export interface YouTubeOptions {
  /** ≤ 100 characters. Defaults to the request title. */
  title?: string;
  description?: string;
  tags?: string[];
  categoryId?: string;
  privacyStatus?: 'public' | 'unlisted' | 'private';
  /** COPPA declaration; sent explicitly (default false). */
  madeForKids?: boolean;
  notifySubscribers?: boolean;
  firstComment?: string;
}

export interface UploadVideoRequest {
  /** Upload-Post profile username. */
  profile: string;
  platforms: PublishPlatform[];
  video: { bytes: Uint8Array; filename: string; mime: string };
  title: string;
  description?: string;
  /** Our UUID: sent as the `request_id` form field AND as the `Idempotency-Key` header. Reuse it only to re-send the same publication. */
  requestId: string;
  /** Our publication id: sent as `external_id`, the lookup key after an unclear outcome. */
  externalId: string;
  scheduledAt?: Date;
  /** IANA zone for the schedule display; the instant is always sent in UTC. */
  timezone?: string;
  /** Fictional / AI presenter: platform AI labels are set (REQUIREMENTS D4). */
  isAiGenerated: boolean;
  brandedContent: BrandedContent;
  /** Access test (REQUIREMENTS D1): the safest non-public mode per platform. Refused for platforms without one. */
  accessTest?: boolean;
  perPlatform?: { tiktok?: TikTokOptions; instagram?: InstagramOptions; youtube?: YouTubeOptions };
}

export type PlatformState = 'published' | 'in_inbox' | 'failed' | 'pending' | 'unknown';
/**
 * - `never`: do not re-send this platform (it published, the content or account must change first, or it is still running).
 * - `safe`: the provider's retry endpoint may be used (rate or daily limits, platform outage).
 * - `after_reconcile`: the post may exist; check the account before anything else.
 */
export type RetryAdvice = 'never' | 'safe' | 'after_reconcile';

export interface PlatformOutcome {
  platform: string;
  state: PlatformState;
  /** Only when it starts with http (TikTok may send plain text here). */
  postUrl: string | null;
  postId: string | null;
  errorCode?: string;
  /** Sanitised, bounded provider text. Untrusted: display only. */
  errorMessage?: string;
  retry: RetryAdvice;
  warnings: string[];
  /** Published but the public URL/id is not final yet (TikTok moderation): re-read later. */
  postIdPending: boolean;
  /** A later request (provider retry) published this platform. */
  retriedIn?: string;
}

export type OverallStatus = 'pending' | 'in_progress' | 'completed' | 'scheduled' | 'cancelled' | 'unknown';

export interface UploadStatus {
  requestId: string;
  jobId?: string;
  externalId?: string | null;
  /** `completed` means every platform has a final result, success OR failure: read `perPlatform`. */
  overall: OverallStatus;
  /** The provider's own word, for diagnostics. */
  providerStatus: string;
  perPlatform: PlatformOutcome[];
  /** Sanitised provider payload (no `feedback`, no emails). */
  raw: unknown;
}

export interface UploadAccepted {
  requestId: string;
  jobId: string | null;
  /** accepted = processing in the background; scheduled = waits for its time; finished = the provider answered synchronously. */
  state: 'accepted' | 'scheduled' | 'finished';
  scheduledAt: Date | null;
  /** The provider recognised the request id and returned the original upload (no second post). */
  idempotentReplay: boolean;
  /** Present when the provider already reported per-platform results. */
  status: UploadStatus | null;
  /** What the adapter decided on the caller's behalf (privacy for an access test, disclosure limits). */
  notes: string[];
  raw: unknown;
}

export interface PostMetrics {
  platform: string;
  postId: string | null;
  postUrl: string | null;
  /** Null = not reported (never zero by default). */
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  error?: string;
  raw: unknown;
}

export interface WebhookEvent {
  /** Same on every retry of one delivery: the dedupe key. */
  deliveryId: string | null;
  attempt: number | null;
  /** Normalised with underscores: upload_completed, social_account_connected, social_account_disconnected, social_account_reauth_required, post_analytics_updated, … */
  event: string;
  createdAt: Date | null;
  profile: string | null;
  platform: string | null;
  requestId: string | null;
  jobId: string | null;
  externalId: string | null;
  /** upload_completed: the normalised platform result. */
  outcome: PlatformOutcome | null;
  /** social_account_*: which account changed. */
  account: { platform: string; accountId: string | null; status: string | null; reason: string | null } | null;
  /** post_analytics_updated: join on platform + postId (no request id is sent). */
  metrics: { postId: string | null; views: number | null; likes: number | null; comments: number | null; shares: number | null; checkpoint: string | null } | null;
  raw: unknown;
}

export interface PublishingProvider {
  id: PublishingProviderId;
  validate(): Promise<ValidateResult>;
  listProfiles(): Promise<Profile[]>;
  createProfile(username: string): Promise<Profile>;
  connectUrl(profile: string, opts: { redirectUrl: string; platforms: PublishPlatform[] }): Promise<ConnectUrl>;
  uploadVideo(req: UploadVideoRequest): Promise<UploadAccepted>;
  getStatus(ref: { requestId: string } | { jobId: string }): Promise<UploadStatus>;
  findByExternalId(externalId: string): Promise<UploadStatus | null>;
  cancelScheduled(jobId: string): Promise<{ cancelled: boolean; tooLate: boolean }>;
  retryFailed(requestId: string): Promise<UploadAccepted>;
  analytics(requestId: string): Promise<PostMetrics[]>;
  verifyWebhook(rawBody: string, headers: HeaderSource, secret: string): WebhookEvent;
}

export type HeaderSource = Headers | Record<string, string | string[] | undefined>;

export type PublishingErrorCode =
  | 'auth'
  | 'plan_limit'
  | 'platform_not_allowed'
  | 'quota'
  | 'rate_limited'
  | 'idempotency_in_progress'
  | 'validation'
  | 'not_found'
  | 'too_late'
  | 'timeout'
  | 'network'
  | 'unknown_outcome'
  | 'provider';

const HTTP_STATUS: Record<PublishingErrorCode, number> = {
  auth: 502,
  plan_limit: 422,
  platform_not_allowed: 422,
  quota: 429,
  rate_limited: 429,
  idempotency_in_progress: 409,
  validation: 400,
  not_found: 404,
  too_late: 409,
  timeout: 504,
  network: 502,
  unknown_outcome: 502,
  provider: 502,
};

export interface PublishingErrorInit {
  /** True when the request may have reached the provider (timeout or connection loss after sending, 5xx on a write). */
  outcomeUnknown?: boolean;
  httpStatus?: number;
  /** Provider's code (`error_code`, `code`, `reason`, `error_type`). */
  providerCode?: string;
  retryAfterSeconds?: number;
  /** Sanitised provider body (no `feedback`, no emails). */
  body?: unknown;
}

/** A typed publishing failure. Never contains the API key; message text is sanitised. */
export class PublishingError extends AppError {
  readonly reason: PublishingErrorCode;
  readonly outcomeUnknown: boolean;
  readonly httpStatus?: number;
  readonly providerCode?: string;
  readonly retryAfterSeconds?: number;
  readonly body?: unknown;

  constructor(reason: PublishingErrorCode, message: string, init: PublishingErrorInit = {}) {
    super(`publishing_${reason}`, message, HTTP_STATUS[reason], {
      reason,
      outcomeUnknown: init.outcomeUnknown ?? false,
      httpStatus: init.httpStatus,
      providerCode: init.providerCode,
      retryAfterSeconds: init.retryAfterSeconds,
    });
    this.reason = reason;
    this.outcomeUnknown = init.outcomeUnknown ?? false;
    this.httpStatus = init.httpStatus;
    this.providerCode = init.providerCode;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.body = init.body;
  }
}
