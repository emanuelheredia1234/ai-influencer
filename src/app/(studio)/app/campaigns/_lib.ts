import type { PrimaryOutcome } from '@/db/types';

export const OUTCOME_LABEL: Record<PrimaryOutcome, string> = {
  sales: 'Sales (verified orders)',
  subscriptions: 'Subscriptions',
  leads: 'Qualified leads',
  traffic: 'Traffic',
  awareness: 'Awareness',
};

export const CAMPAIGN_TABS = ['overview', 'creatives', 'scripts', 'renders', 'exports'] as const;
export type CampaignTab = (typeof CAMPAIGN_TABS)[number];

export const TAB_LABEL: Record<CampaignTab, string> = {
  overview: 'Overview',
  creatives: 'Videos',
  scripts: 'Scripts',
  renders: 'Renders',
  exports: 'Exports',
};

export function tabOf(value: string | string[] | undefined): CampaignTab {
  return typeof value === 'string' && (CAMPAIGN_TABS as readonly string[]).includes(value) ? (value as CampaignTab) : 'overview';
}

export function seconds(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  const s = ms / 1000;
  return `${Number.isInteger(s) ? s : s.toFixed(1)} s`;
}

export function tabHref(campaignId: string, tab: CampaignTab, creativeId?: string | null): string {
  const q = new URLSearchParams();
  if (tab !== 'overview') q.set('tab', tab);
  if (creativeId) q.set('creative', creativeId);
  const s = q.toString();
  return `/app/campaigns/${campaignId}${s ? `?${s}` : ''}`;
}
