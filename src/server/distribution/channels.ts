/**
 * Channel rules (REQUIREMENTS D2) as data. The accounts page shows them; createPublication and
 * the release reads them to decide where the tracked link goes and what a direct post needs.
 */
import type { Channel } from '@/db/types';
import { ACCESS_TEST_SUPPORT } from '@/server/providers/publishing';

/**
 * Where the clickable link of a publication lives:
 * - `placement`: one tracked link per publication and placement (creative credit).
 * - `shared_profile`: the account's bio link, shared by every post; credits the account or
 *   campaign only (REQUIREMENTS A5), never one video.
 * - `channel_profile`: YouTube Shorts: links in the description and comments are not
 *   clickable, so the post points to the channel profile link (also shared, profile credit).
 */
export type LinkMode = 'placement' | 'shared_profile' | 'channel_profile';

export interface ChannelRule {
  channel: Channel;
  label: string;
  /** Can the studio post here itself through Upload-Post (after a proven access test)? */
  directPublishing: boolean;
  /** What direct publishing needs on this channel. */
  releaseRule: string;
  /** What happens when direct publishing is not available, and how it is measured. */
  fallback: string;
  linkMode: LinkMode;
  /** The `links.placement` value given to the tracked link. */
  linkPlacement: string;
  linkBehavior: string;
  /** How the private access test runs here, or why it cannot. */
  accessTest: { supported: boolean; mode: string | null; note: string };
  /** The pilot's default way to post on this channel. */
  pilotDefault: string;
  /** Extra plan or account requirements. */
  requirements: string[];
}

export const CHANNEL_RULES: Record<Channel, ChannelRule> = {
  tiktok: {
    channel: 'tiktok',
    label: 'TikTok',
    directPublishing: true,
    releaseRule:
      'A private account-upload tool is outside TikTok’s intended Direct Post use, and unaudited uploads stay private. The owner keeps control and consents to each post.',
    fallback: 'Native posting in the TikTok app for the pilot: the studio prepares the video, caption and disclosure; the owner posts and pastes the post link.',
    linkMode: 'placement',
    linkPlacement: 'profile_link',
    linkBehavior: 'Caption links are not clickable. Put the tracked link in the profile and verify it opens before promising it in the video.',
    accessTest: ACCESS_TEST_SUPPORT.tiktok,
    pilotDefault: 'Export and post natively',
    requirements: [
      'Posting to TikTok through Upload-Post needs a paid Upload-Post plan (Basic or higher).',
      'Review the promotional (“your brand”) and AI-generated disclosure settings on every post.',
      'An “only me” access test cannot carry a paid-partnership label: such a test goes to the TikTok inbox as a draft, which checks the connection only. Direct publishing stays off; post the export.',
    ],
  },
  instagram: {
    channel: 'instagram',
    label: 'Instagram',
    directPublishing: true,
    releaseRule:
      'Needs a professional (Business or Creator) account, a working login route and publishing permission. Confirm the Reel format works on the connected account.',
    fallback: 'Export the Reel, cover and caption when access is missing; the owner posts it and pastes the post link.',
    linkMode: 'shared_profile',
    linkPlacement: 'profile_link',
    linkBehavior: 'Only the profile link is clickable. A shared profile link identifies the account or campaign, never one video.',
    accessTest: ACCESS_TEST_SUPPORT.instagram,
    pilotDefault: 'Export and post natively',
    requirements: [
      'Instagram has no private or draft mode through Upload-Post and posts cannot be deleted by API, so a private access test is impossible: use the export.',
      'The AI label cannot be removed after posting.',
    ],
  },
  youtube: {
    channel: 'youtube',
    label: 'YouTube Shorts',
    directPublishing: true,
    releaseRule: 'Disclose realistic synthetic scenes in the upload flow (“altered or synthetic content”).',
    fallback: 'Upload in YouTube Studio from the export when access is missing.',
    linkMode: 'channel_profile',
    linkPlacement: 'channel_profile_link',
    linkBehavior:
      'Links in a Short’s description and comments are not clickable. Point viewers to the channel profile link, tagged for this placement; the individual Short stays unassigned.',
    accessTest: ACCESS_TEST_SUPPORT.youtube,
    pilotDefault: 'Direct publishing after a private test',
    requirements: ['Custom thumbnails need a phone-verified channel.'],
  },
  owned_web: {
    channel: 'owned_web',
    label: 'Owned web page',
    directPublishing: false,
    releaseRule: 'Use cleared media and an approved audience. Each distinct clickable placement gets its own tracked link.',
    fallback: 'The owner places the video and link on the page; open the exact link on a phone before announcing it.',
    linkMode: 'placement',
    linkPlacement: 'page',
    linkBehavior: 'Each clickable placement on the page has its own tracked link. Check redirects, consent behavior, checkout availability and the final price.',
    accessTest: { supported: false, mode: null, note: 'Owned pages are published by the owner; there is no account to test.' },
    pilotDefault: 'Export',
    requirements: [],
  },
  email: {
    channel: 'email',
    label: 'Email',
    directPublishing: false,
    releaseRule: 'Send only to an approved audience that agreed to receive it. Each clickable placement gets its own tracked link.',
    fallback: 'The owner sends it from their email tool; open the exact link on a phone first.',
    linkMode: 'placement',
    linkPlacement: 'email_body',
    linkBehavior: 'Each clickable placement in the email has its own tracked link. No personal data goes into the link.',
    accessTest: { supported: false, mode: null, note: 'Emails are sent by the owner; there is no account to test.' },
    pilotDefault: 'Export',
    requirements: [],
  },
};

export function channelRule(channel: Channel): ChannelRule {
  return CHANNEL_RULES[channel];
}
