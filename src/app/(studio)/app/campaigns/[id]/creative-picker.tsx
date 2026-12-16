import Link from 'next/link';
import { ANGLE_LABEL, type CampaignDetail, type CreativeSummary } from '@/server/creative';
import { cx, EmptyState } from '@/ui';
import { tabHref, type CampaignTab } from '../_lib';

/** One link per video of the campaign; the selected one is marked. Wraps at 360 px. */
export function CreativePicker({ campaign, creative, tab }: { campaign: CampaignDetail; creative: CreativeSummary | null; tab: CampaignTab }) {
  if (campaign.creatives.length === 0) {
    return (
      <EmptyState icon="megaphone" title="No videos yet">
        Add a video on the Videos tab first.
      </EmptyState>
    );
  }
  return (
    <nav aria-label="Videos" className="mb-4 flex flex-wrap gap-2">
      {campaign.creatives.map((c) => (
        <Link
          key={c.id}
          href={tabHref(campaign.id, tab, c.id)}
          aria-current={c.id === creative?.id ? 'page' : undefined}
          className={cx(
            'inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-sm',
            c.id === creative?.id ? 'border-violet bg-violet text-white' : 'border-line bg-white text-ink hover:bg-wash',
          )}
        >
          <span className="num">{c.code}</span>
          <span>{ANGLE_LABEL[c.angle]}</span>
        </Link>
      ))}
    </nav>
  );
}
