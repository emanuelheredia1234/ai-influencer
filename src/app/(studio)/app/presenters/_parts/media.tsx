import type { ReactNode } from 'react';
import { formatMoney } from '@/lib/money';
import type { Quote } from '@/server/providers/presenter-video';
import { cx } from '@/ui';

/**
 * A generated still (private: served by /api/media to owners and editors only). Viewers see a
 * plain box that says so, never a broken image.
 */
export function Still({
  assetId,
  alt,
  canOpen,
  caption,
  className,
  size = 'md',
}: {
  assetId: string;
  alt: string;
  canOpen: boolean;
  caption?: ReactNode;
  className?: string;
  /** `fill` takes the width of its grid cell (side-by-side comparisons). */
  size?: 'sm' | 'md' | 'fill';
}) {
  const width = size === 'fill' ? '' : size === 'sm' ? 'max-w-[80px]' : 'max-w-[180px]';
  return (
    <figure className={cx('m-0 min-w-0', className)}>
      {canOpen ? (
        // eslint-disable-next-line @next/next/no-img-element -- a private generated still, streamed by /api/media
        <img
          src={`/api/media/${assetId}`}
          alt={alt}
          width={size === 'md' ? 180 : 80}
          height={size === 'md' ? 320 : 142}
          loading="lazy"
          className={cx('block aspect-[9/16] h-auto w-full rounded-lg border border-line bg-mist object-cover', width)}
        />
      ) : (
        <div role="img" aria-label={`${alt} (only owners and editors can open generated files)`} className={cx('flex aspect-[9/16] w-full items-center justify-center rounded-lg border border-dashed border-line bg-mist p-2 text-center text-xs text-slate', width)}>
          Owners and editors can open this file.
        </div>
      )}
      {caption ? <figcaption className="mt-1 text-xs leading-4 text-slate">{caption}</figcaption> : null}
    </figure>
  );
}

/** A private audio file (a voice sample or a spoken line) with the browser's player. */
export function AudioPlayer({ assetId, label, canOpen }: { assetId: string; label: string; canOpen: boolean }) {
  if (!canOpen) return <p className="text-sm text-slate">Owners and editors can listen to {label.toLowerCase()}.</p>;
  return (
    <audio controls preload="none" aria-label={label} className="block w-full max-w-sm">
      <source src={`/api/media/${assetId}`} type="audio/wav" />
    </audio>
  );
}

/** What a paid step reserves, in the confirmation dialog: the amount, then the quote's own sentence. */
export function QuoteBody({ quote, problem, what }: { quote: Quote | null | undefined; problem?: string | null; what: string }) {
  if (!quote) {
    return (
      <p>
        {what} cannot be quoted now{problem ? `: ${problem}` : '.'} Nothing would be reserved, so it will not start.
      </p>
    );
  }
  return (
    <>
      <p>
        {what}. Up to <strong className="num text-ink">{formatMoney(quote.estimateMaxMinor, quote.currency)}</strong> is reserved from this month&rsquo;s
        budget before anything is sent{quote.source === 'simulated' ? ' (simulated: nothing is paid)' : ''}.
      </p>
      <p className="mt-2 text-sm leading-5">{quote.basis}</p>
    </>
  );
}

/** "up to $0.20" for a button hint, or a dash when there is no quote. */
export function quoteShort(quote: Quote | null | undefined): string {
  return quote ? `up to ${formatMoney(quote.estimateMaxMinor, quote.currency)}` : 'no quote';
}
