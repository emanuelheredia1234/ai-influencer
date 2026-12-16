import type { EvidenceLabel as EvidenceKind } from '@/db/types';
import { cx } from './cx';

/** Wording for each evidence label (REQUIREMENTS A6). */
export const EVIDENCE_LABELS: Readonly<Record<EvidenceKind, { label: string; meaning: string }>> = {
  observed: {
    label: 'Observed',
    meaning: 'Recorded by this app or confirmed by the provider that handled it.',
  },
  self_reported: {
    label: 'Self-reported',
    meaning: 'Reported by a platform or seller. This app could not check it.',
  },
  modeled: {
    label: 'Modeled',
    meaning: 'Estimated from an assumption. It is replaced when the real figure arrives.',
  },
  unknown: {
    label: 'Unknown',
    meaning: 'No evidence is available, so the value is left blank.',
  },
};

const MARK: Record<EvidenceKind, string> = {
  observed: 'bg-done',
  self_reported: 'bg-violet',
  modeled: 'border border-dashed border-slate bg-transparent',
  unknown: 'border border-slate bg-transparent',
};

const MARK_ON_DARK: Record<EvidenceKind, string> = {
  observed: 'bg-mint',
  self_reported: 'bg-lavender',
  modeled: 'border border-dashed border-lavender bg-transparent',
  unknown: 'border border-lavender bg-transparent',
};

export interface EvidenceLabelProps {
  /** How the number next to it was obtained. `self-reported` is accepted as a spelling of `self_reported`. */
  kind: EvidenceKind | 'self-reported' | null | undefined;
  /** Show the one-sentence meaning after the label instead of only on hover. */
  explain?: boolean;
  /** Set on navy surfaces (DarkPanel, a dark stat tile). */
  onDark?: boolean;
  className?: string;
}

/**
 * Says how a number was obtained: observed, self-reported, modeled or unknown. Put one next
 * to every metric that is not plainly a ledger fact. A missing or unrecognized kind shows as
 * "Unknown" rather than vouching for the number. Each kind has its own mark as well as its
 * own word, so the label does not depend on color.
 */
export function EvidenceLabel({ kind, explain = false, onDark = false, className }: EvidenceLabelProps) {
  const normalized = (kind === 'self-reported' ? 'self_reported' : kind) ?? 'unknown';
  const key: EvidenceKind = normalized in EVIDENCE_LABELS ? normalized : 'unknown';
  const { label, meaning } = EVIDENCE_LABELS[key];
  return (
    <span className={cx(onDark ? 'text-lavender' : 'text-slate', className)} data-evidence={key} title={explain ? undefined : meaning}>
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap align-baseline">
        <span aria-hidden="true" className={cx('inline-block size-2 flex-none rounded-full', (onDark ? MARK_ON_DARK : MARK)[key])} />
        <span className="eyebrow">{label}</span>
      </span>
      {explain ? <span className="ml-2 text-sm leading-5">{meaning}</span> : <span className="sr-only">: {meaning}</span>}
    </span>
  );
}
