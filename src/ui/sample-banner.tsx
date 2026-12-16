import { cx } from './cx';

/**
 * The strip shown on every page of a demo workspace (REQUIREMENTS I3: demo data is isolated
 * and visibly labeled). The console shell renders it; pages do not need to.
 */
export function SampleBanner({ className }: { className?: string }) {
  return (
    <div
      role="note"
      aria-label="Sample data"
      data-sample-banner="true"
      className={cx('flex items-center gap-2 border-b border-review-line bg-review-tint px-4 py-1.5 text-sm leading-5 text-ink sm:px-6 md:px-8', className)}
    >
      <span className="eyebrow flex-none rounded bg-review px-1.5 text-white">Sample data</span>
      <span className="min-w-0">
        Everything here is simulated.
        <span className="hidden sm:inline"> No real posts, payments or messages are sent from this workspace.</span>
      </span>
    </div>
  );
}
