import type { ReactNode } from 'react';
import { cx } from './cx';

export type ChipTone = 'held' | 'review' | 'done' | 'neutral';

const TONE: Record<ChipTone, string> = {
  held: 'border-held-line bg-held-tint text-held',
  review: 'border-review-line bg-review-tint text-review',
  done: 'border-done-line bg-done-tint text-done',
  neutral: 'border-line bg-mist text-slate',
};

export interface ChipProps {
  children: ReactNode;
  /** HELD (red), REVIEW (amber), DONE (mint) or neutral (grey). */
  tone?: ChipTone;
  /** Longer explanation shown on hover. */
  title?: string;
  className?: string;
}

/** A short status label. The text carries the meaning; the color only reinforces it. */
export function Chip({ children, tone = 'neutral', title, className }: ChipProps) {
  return (
    <span
      title={title}
      data-tone={tone}
      className={cx('eyebrow inline-flex flex-none items-center whitespace-nowrap rounded-md border px-2 py-0.5', TONE[tone], className)}
    >
      {children}
    </span>
  );
}

/**
 * Tone of every status value stored in the database (`src/db/schema`), by value. The same
 * word means the same thing wherever it appears; a test fails when the schema gains a status
 * that is missing here.
 *
 * - held: stopped, and it needs a person
 * - review: waiting for a decision or a check
 * - done: finished or in good standing
 * - neutral: in progress, not started, or put away
 */
export const STATUS_TONES: Readonly<Record<string, ChipTone>> = {
  // held
  held: 'held',
  on_hold: 'held',
  blocked: 'held',
  failed: 'held',
  rejected: 'held',
  unclear: 'held',
  revoked: 'held',
  error: 'held',
  needs_reauth: 'held',
  conflict: 'held',
  unsupported: 'held',
  reversed: 'held',
  deny: 'held',
  // A presenter clip stopped by the provider's moderation, or a paid request whose outcome is lost.
  moderated: 'held',
  unknown: 'held',

  // review
  review: 'review',
  in_review: 'review',
  needs_review: 'review',
  awaiting_approval: 'review',
  requested: 'review',
  proposed: 'review',
  ready_to_decide: 'review',
  changed: 'review',
  stale: 'review',
  overdue: 'review',
  restricted: 'review',
  unreadable_scan: 'review',
  unmatched: 'review',
  unvalidated: 'review',
  inconclusive: 'review',
  open: 'review',

  // done
  done: 'done',
  approved: 'done',
  active: 'done',
  paid: 'done',
  published: 'done',
  verified: 'done',
  succeeded: 'done',
  passed: 'done',
  connected: 'done',
  current: 'done',
  resolved: 'done',
  processed: 'done',
  settled: 'done',
  supported: 'done',
  rendered: 'done',
  ready: 'done',
  completed: 'done',
  chosen: 'done',
  validated: 'done',
  decided: 'done',
  used: 'done',
  allow: 'done',
  ok: 'done',

  // neutral
  info: 'neutral',
  none: 'neutral',
  draft: 'neutral',
  preview: 'neutral',
  pending: 'neutral',
  awaiting_payment: 'neutral',
  queued: 'neutral',
  running: 'neutral',
  researching: 'neutral',
  drafting: 'neutral',
  checking: 'neutral',
  rendering: 'neutral',
  // A render waiting for its presenter clips, and a presenter request on its way.
  preparing: 'neutral',
  reserved: 'neutral',
  submitting: 'neutral',
  submitted: 'neutral',
  publishing: 'neutral',
  scheduled: 'neutral',
  // An exported file is not a publication until someone verifies the post (REQUIREMENTS D3).
  exported: 'neutral',
  received: 'neutral',
  ignored: 'neutral',
  testing: 'neutral',
  waiting_window: 'neutral',
  paused: 'neutral',
  disabled: 'neutral',
  expired: 'neutral',
  cancelled: 'neutral',
  canceled: 'neutral',
  superseded: 'neutral',
  retired: 'neutral',
  archived: 'neutral',
  dismissed: 'neutral',
  discarded: 'neutral',
  dropped: 'neutral',
  released: 'neutral',
  rolled_back: 'neutral',
};

const STATUS_LABELS: Readonly<Record<string, string>> = {
  on_hold: 'On hold',
  needs_reauth: 'Reconnect',
  canceled: 'Cancelled',
  ok: 'OK',
  deny: 'Denied',
  allow: 'Allowed',
  waiting_window: 'Waiting for purchase window',
  none: 'Not started',
};

export interface ChipSpec {
  tone: ChipTone;
  /** Human wording, e.g. "Awaiting approval". The chip shows it in capitals. */
  label: string;
}

/**
 * Map a stored status value to a chip: `statusChip('on_hold')` → `{ tone: 'held', label: 'On hold' }`.
 * A value this map does not know gets a neutral chip with the value spelled out, so a new
 * status is never shown as good or bad by accident. A missing value gives "Unknown".
 */
export function statusChip(status: string | null | undefined): ChipSpec {
  const key = (status ?? '').trim().toLowerCase();
  if (!key) return { tone: 'neutral', label: 'Unknown' };
  const words = key.replace(/[_-]+/g, ' ');
  return {
    tone: STATUS_TONES[key] ?? 'neutral',
    label: STATUS_LABELS[key] ?? words.charAt(0).toUpperCase() + words.slice(1),
  };
}

/** `<StatusChip status={order.status} />`: the chip for a stored status value. */
export function StatusChip({
  status,
  label,
  tone,
  className,
}: {
  status: string | null | undefined;
  /** Override the wording (the tone still follows the status). */
  label?: ReactNode;
  /** Override the tone where one table gives a word a different weight. */
  tone?: ChipTone;
  className?: string;
}) {
  const spec = statusChip(status);
  return (
    <Chip tone={tone ?? spec.tone} className={className}>
      {label ?? spec.label}
    </Chip>
  );
}
