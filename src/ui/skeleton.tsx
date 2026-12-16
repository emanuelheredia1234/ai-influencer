import { cx } from './cx';

/** A grey block that stands in for content while it loads. Size it with classes. */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cx('skeleton', className)} />;
}

/** Stand-in for a paragraph. */
export function SkeletonText({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <div aria-hidden="true" className={cx('space-y-2', className)}>
      {Array.from({ length: lines }, (_, index) => (
        <div key={index} className={cx('skeleton h-4', index === lines - 1 ? 'w-2/3' : 'w-full')} />
      ))}
    </div>
  );
}

/**
 * Stand-in for a whole console page: a header, a row of tiles and a list. Used by the
 * console's `loading.tsx`; pages with a different shape can compose their own from Skeleton.
 */
export function PageSkeleton({ label = 'Loading' }: { label?: string }) {
  return (
    <div role="status" aria-busy="true">
      <span className="sr-only">{label}</span>
      <div aria-hidden="true">
        <div className="skeleton mb-2 h-3 w-24" />
        <div className="skeleton mb-3 h-8 w-64 max-w-full" />
        <div className="skeleton mb-6 h-4 w-96 max-w-full" />
        <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, index) => (
            <div key={index} className="rounded-xl border border-line bg-white p-4">
              <div className="skeleton mb-3 h-3 w-20" />
              <div className="skeleton h-7 w-24" />
            </div>
          ))}
        </div>
        <div className="rounded-xl border border-line bg-white">
          {Array.from({ length: 5 }, (_, index) => (
            <div key={index} className="flex items-center gap-3 border-b border-line px-4 py-4 last:border-b-0">
              <div className="skeleton h-5 w-16" />
              <div className="skeleton h-4 flex-1" />
              <div className="skeleton hidden h-4 w-24 sm:block" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
