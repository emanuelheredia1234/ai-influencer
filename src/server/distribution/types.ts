/**
 * Row types, constants and small pure helpers of the distribution domain. No database access.
 */
import type { connectedAccounts, platformMetrics, publications, replyDrafts } from '@/db/schema';
import type { AccountCapabilities, Channel, CommercialRelationship, PublicationDisclosure } from '@/db/types';
import type { BrandedContent, PublishPlatform } from '@/server/providers/publishing';
import { PUBLISH_PLATFORMS } from '@/server/providers/publishing';

export type Publication = typeof publications.$inferSelect;
export type PublicationStatus = Publication['status'];
export type PublicationMode = Publication['mode'];
export type ConnectedAccount = typeof connectedAccounts.$inferSelect;
export type PlatformMetric = typeof platformMetrics.$inferSelect;
export type ReplyDraft = typeof replyDrafts.$inferSelect;

/** Subject type used with core approvals, holds and dependencies. */
export const PUBLICATION_SUBJECT = 'publication';
/** Provider name on `connected_accounts` rows of Upload-Post profiles' social accounts. */
export const UPLOAD_POST = 'upload_post';

export const CHANNELS: readonly Channel[] = ['tiktok', 'instagram', 'youtube', 'owned_web', 'email'];

export const CHANNEL_LABEL: Record<Channel, string> = {
  tiktok: 'TikTok',
  instagram: 'Instagram',
  youtube: 'YouTube Shorts',
  owned_web: 'Owned web page',
  email: 'Email',
};

/** Statuses after which nothing more is sent or awaited for a publication. */
export const FINISHED_STATUSES: readonly PublicationStatus[] = ['published', 'verified', 'failed', 'cancelled', 'exported'];
/** Statuses of a publication that still counts as a live release of its render (duplicate check, C5). */
export const LIVE_STATUSES: readonly PublicationStatus[] = [
  'draft',
  'awaiting_approval',
  'approved',
  'queued',
  'publishing',
  'scheduled',
  'published',
  'exported',
  'verified',
  'unclear',
  'on_hold',
];
/** Statuses in which the content may still be edited (an edit needs a fresh approval). */
export const EDITABLE_STATUSES: readonly PublicationStatus[] = ['draft', 'awaiting_approval', 'approved'];

export function isPublishPlatform(value: string | null | undefined): value is PublishPlatform {
  return typeof value === 'string' && (PUBLISH_PLATFORMS as readonly string[]).includes(value);
}

/** The disclosure shape a product's commercial relationship calls for (REQUIREMENTS C6, D4). */
export function commercialFor(relationship: CommercialRelationship): PublicationDisclosure['commercial'] {
  switch (relationship) {
    case 'seller_owned':
      return 'own_brand';
    case 'affiliate':
      return 'affiliate';
    case 'sponsored':
      return 'paid_partnership';
    default:
      return 'none';
  }
}

/** Upload-Post branded-content flag for a disclosure. An affiliate promotes a third party's brand. */
export function brandedContentFor(commercial: PublicationDisclosure['commercial']): BrandedContent {
  if (commercial === 'own_brand') return 'own_brand';
  if (commercial === 'paid_partnership' || commercial === 'affiliate') return 'paid_partnership';
  return 'none';
}

export const AFFILIATE_EXPLANATION = 'We earn a commission if you buy through this link.';

/** The capability that lets the studio post to an account itself (REQUIREMENTS D1). */
export function directPublishOf(capabilities: AccountCapabilities | null | undefined): AccountCapabilities['directPublish'] | null {
  return capabilities?.directPublish ?? null;
}

/** Human labels for publication statuses, used on the pages. */
export const STATUS_LABEL: Record<PublicationStatus, string> = {
  draft: 'Draft',
  awaiting_approval: 'Awaiting approval',
  approved: 'Approved',
  queued: 'Queued',
  publishing: 'Publishing',
  scheduled: 'Scheduled',
  published: 'Published',
  exported: 'Exported',
  verified: 'Verified',
  failed: 'Failed',
  unclear: 'Unclear',
  cancelled: 'Cancelled',
  on_hold: 'On hold',
};
