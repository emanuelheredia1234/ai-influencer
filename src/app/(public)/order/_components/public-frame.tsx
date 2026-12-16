import type { ReactNode } from 'react';
import { Chip, SampleBanner } from '@/ui';

/**
 * Frame of the buyer-facing commerce pages (order confirmation, test checkout): the seller's
 * name, the SAMPLE DATA strip in a demo workspace and a TEST label for test payments. No
 * analytics, pixels or third-party scripts.
 */
export function PublicFrame({
  sellerName,
  isDemo,
  isTest,
  testLabel = 'Test payment',
  children,
}: {
  sellerName: string;
  isDemo: boolean;
  isTest: boolean;
  testLabel?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-dvh flex-col bg-mist">
      {isDemo ? <SampleBanner /> : null}
      <header className="border-b border-line bg-white">
        <div className="mx-auto flex max-w-xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <p className="min-w-0 truncate font-display text-base font-semibold text-ink">{sellerName}</p>
          {isTest ? <Chip tone="review">{testLabel}</Chip> : null}
        </div>
      </header>
      <main className="mx-auto w-full max-w-xl flex-1 px-4 py-6 sm:px-6 sm:py-10">{children}</main>
      <footer className="mx-auto w-full max-w-xl px-4 pb-8 text-sm leading-5 text-slate sm:px-6">
        This page uses no tracking. Your order stays available whatever you chose about optional analytics.
      </footer>
    </div>
  );
}
