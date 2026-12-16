/**
 * The exact `POST /upload` form fields for a request (research §3, field list per platform).
 * Pure: the same request always yields the same fields, so the simulator, the tests and the
 * real adapter agree on what is sent.
 *
 * Disclosure (REQUIREMENTS D4):
 * - AI presenter: `is_ai_generated` (cross-platform: Instagram "AI info"), plus TikTok `is_aigc`
 *   (Direct Post only) and YouTube `containsSyntheticMedia`.
 * - Own brand: TikTok `brand_organic_toggle`. YouTube and Instagram have no own-brand field.
 * - Paid partnership: TikTok `brand_content_toggle`, YouTube `hasPaidProductPlacement`.
 *   Instagram has no paid-partnership field through Upload-Post: the caller must keep the
 *   on-screen and caption disclosure (reported in `notes`).
 *
 * Access tests (REQUIREMENTS D1) use the safest non-public mode each platform supports:
 * YouTube `privacyStatus=private`; TikTok `privacy_level=SELF_ONLY`, or the inbox draft
 * (`post_mode=MEDIA_UPLOAD`) when SELF_ONLY is impossible (paid partnership) or asked for.
 * Instagram has no private or draft mode and its posts cannot be deleted by API: refused.
 */
import { PublishingError, type PublishPlatform, type UploadVideoRequest } from './types';

export interface AccessTestSupport {
  supported: boolean;
  /** The field and value the adapter sends, for the owner to read. */
  mode: string | null;
  note: string;
}

export const ACCESS_TEST_SUPPORT: Record<PublishPlatform, AccessTestSupport> = {
  youtube: {
    supported: true,
    mode: 'privacyStatus=private',
    note: 'Uploaded as a private video: only the channel owner can see it.',
  },
  tiktok: {
    supported: true,
    mode: 'privacy_level=SELF_ONLY (or post_mode=MEDIA_UPLOAD)',
    note: 'Posted as "only me", or sent to the TikTok inbox as a draft. TikTok posts cannot be deleted by API.',
  },
  instagram: {
    supported: false,
    mode: null,
    note: 'Instagram has no private or draft mode through Upload-Post, and its posts cannot be deleted by API: any test there is a public post.',
  },
};

export function accessTestSupport(platform: PublishPlatform): AccessTestSupport {
  return ACCESS_TEST_SUPPORT[platform];
}

export type FormField = [name: string, value: string];

export interface UploadPlan {
  fields: FormField[];
  notes: string[];
}

const PROFILE_RE = /^[A-Za-z0-9_@-]{1,100}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{8,200}$/;
const bool = (v: boolean) => (v ? 'true' : 'false');

function invalid(message: string): PublishingError {
  return new PublishingError('validation', message);
}

/** Checks every rule that does not need the provider. Throws `PublishingError('validation')`. */
export function checkUploadRequest(req: UploadVideoRequest, now: Date): void {
  if (!PROFILE_RE.test(req.profile)) throw invalid('The profile name may contain only letters, digits, _, @ and -.');
  if (req.platforms.length === 0) throw invalid('Choose at least one platform.');
  if (new Set(req.platforms).size !== req.platforms.length) throw invalid('A platform is listed twice.');
  for (const p of req.platforms) if (!(p in ACCESS_TEST_SUPPORT)) throw invalid(`"${p}" is not a supported platform.`);
  if (!REQUEST_ID_RE.test(req.requestId)) throw invalid('The request id must be 8–200 letters, digits or - _ . : characters.');
  if (!req.externalId || req.externalId.length > 255) throw invalid('The external id is required and must be at most 255 characters.');
  if (!req.title.trim()) throw invalid('A title is required (YouTube needs one).');
  if (!(req.video.bytes instanceof Uint8Array) || req.video.bytes.byteLength === 0) throw invalid('The video is empty.');
  if (!/^video\//.test(req.video.mime)) throw invalid('The file must be a video.');
  if (req.platforms.includes('instagram') && req.video.bytes.byteLength > 300 * 1024 * 1024) throw invalid('Instagram accepts videos up to 300 MB.');
  if (req.platforms.includes('youtube')) {
    const ytTitle = req.perPlatform?.youtube?.title ?? req.title;
    if (ytTitle.length > 100) throw invalid('The YouTube title must be at most 100 characters.');
  }
  if (req.scheduledAt) {
    const at = req.scheduledAt.getTime();
    if (Number.isNaN(at) || at <= now.getTime() + 60_000) throw invalid('A scheduled time must be more than a minute in the future.');
    if (at > now.getTime() + 365 * 86_400_000) throw invalid('A post can be scheduled at most 365 days ahead.');
  }
  if (req.accessTest) {
    const blocked = req.platforms.filter((p) => !ACCESS_TEST_SUPPORT[p].supported);
    if (blocked.length > 0) {
      throw invalid(`An access test cannot run on ${blocked.join(', ')}: ${ACCESS_TEST_SUPPORT[blocked[0]!].note}`);
    }
  }
  const tiktok = req.perPlatform?.tiktok;
  if (req.platforms.includes('tiktok') && !req.accessTest && req.brandedContent === 'paid_partnership' && tiktok?.privacyLevel === 'SELF_ONLY') {
    throw invalid('TikTok does not allow a paid partnership on an "only me" post.');
  }
}

/** The form fields (without the video part). Call `checkUploadRequest` first. */
export function buildUploadPlan(req: UploadVideoRequest): UploadPlan {
  const fields: FormField[] = [];
  const notes: string[] = [];
  const add = (name: string, value: string | number | boolean | undefined | null) => {
    if (value === undefined || value === null || value === '') return;
    fields.push([name, typeof value === 'boolean' ? bool(value) : String(value)]);
  };
  const has = (p: PublishPlatform) => req.platforms.includes(p);

  add('user', req.profile);
  for (const p of req.platforms) add('platform[]', p);
  add('title', req.title);
  add('description', req.description);
  add('async_upload', true);
  add('request_id', req.requestId);
  add('external_id', req.externalId);
  if (req.scheduledAt) {
    // The instant goes out in UTC with timezone=UTC, so it cannot be read in a second zone.
    add('scheduled_date', req.scheduledAt.toISOString());
    add('timezone', 'UTC');
  }
  add('is_ai_generated', req.isAiGenerated);

  if (has('tiktok')) {
    const o = req.perPlatform?.tiktok ?? {};
    add('tiktok_title', o.title);
    let postMode = o.postMode ?? 'DIRECT_POST';
    let privacy = o.privacyLevel;
    if (req.accessTest) {
      if (o.accessTestMode === 'draft' || req.brandedContent === 'paid_partnership') {
        postMode = 'MEDIA_UPLOAD';
        privacy = undefined;
        notes.push(
          req.brandedContent === 'paid_partnership'
            ? 'TikTok: a paid partnership cannot be "only me", so the test goes to the TikTok inbox as a draft.'
            : 'TikTok: the test goes to the TikTok inbox as a draft.',
        );
      } else {
        privacy = 'SELF_ONLY';
        notes.push('TikTok: posted as "only me" (SELF_ONLY) for the access test.');
      }
    }
    if (postMode === 'MEDIA_UPLOAD') {
      add('post_mode', 'MEDIA_UPLOAD');
      notes.push('TikTok: inbox drafts carry no caption, privacy or disclosure settings; the owner finishes the post in the TikTok app.');
    } else {
      add('post_mode', 'DIRECT_POST');
      add('privacy_level', privacy);
      add('is_aigc', req.isAiGenerated);
    }
    if (req.brandedContent === 'own_brand') add('brand_organic_toggle', true);
    if (req.brandedContent === 'paid_partnership') add('brand_content_toggle', true);
    add('disable_comment', o.disableComment);
    add('disable_duet', o.disableDuet);
    add('disable_stitch', o.disableStitch);
    if (o.coverTimestampMs !== undefined) add('cover_timestamp', Math.max(0, Math.trunc(o.coverTimestampMs)));
    add('disable_inbox_fallback', o.disableInboxFallback);
  }

  if (has('instagram')) {
    const o = req.perPlatform?.instagram ?? {};
    add('instagram_description', o.caption);
    add('media_type', o.mediaType);
    add('share_to_feed', o.shareToFeed);
    add('cover_url', o.coverUrl);
    if (o.thumbOffsetMs !== undefined) add('thumb_offset', Math.max(0, Math.trunc(o.thumbOffsetMs)));
    add('instagram_first_comment', o.firstComment);
    if (req.brandedContent === 'paid_partnership') {
      notes.push('Instagram: Upload-Post has no paid-partnership label; keep the disclosure on screen and in the caption.');
    }
  }

  if (has('youtube')) {
    const o = req.perPlatform?.youtube ?? {};
    add('youtube_title', o.title);
    add('youtube_description', o.description);
    for (const tag of o.tags ?? []) add('tags[]', tag);
    add('categoryId', o.categoryId);
    const privacy = req.accessTest ? 'private' : o.privacyStatus;
    if (req.accessTest) notes.push('YouTube: uploaded as a private video for the access test.');
    add('privacyStatus', privacy);
    add('selfDeclaredMadeForKids', o.madeForKids ?? false);
    add('containsSyntheticMedia', req.isAiGenerated);
    if (req.brandedContent === 'paid_partnership') add('hasPaidProductPlacement', true);
    add('youtube_notify_subscribers', o.notifySubscribers);
    add('youtube_first_comment', o.firstComment);
  }

  return { fields, notes };
}
