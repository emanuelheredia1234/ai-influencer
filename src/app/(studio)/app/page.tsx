import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { Chip, EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Home' };

/** Placeholder for the owner queue: the operations domain replaces this page. */
export default async function HomePage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Home"
        title="What needs attention today?"
        description="One queue for the whole workspace. The studio prepares the next step, says what evidence is missing, and holds anything out of date until you decide."
      />
      <EmptyState icon="home" title="The owner queue will appear here">
        Each row will have a status and one action:
        <ul className="mt-2 space-y-2">
          <li className="flex items-start gap-2">
            <Chip tone="held">Held</Chip>
            <span>Work the studio stopped: a price mismatch, a missing right, a budget hold.</span>
          </li>
          <li className="flex items-start gap-2">
            <Chip tone="review">Review</Chip>
            <span>A decision waiting for you: an approval, the next test.</span>
          </li>
          <li className="flex items-start gap-2">
            <Chip tone="done">Done</Chip>
            <span>Finished work worth a look.</span>
          </li>
        </ul>
        <p className="mt-3">Above the queue: paid orders linked to a source, budget left this month, and offers on hold.</p>
      </EmptyState>
    </>
  );
}
