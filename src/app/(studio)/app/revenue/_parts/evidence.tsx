import type { ReactNode } from 'react';
import type { EvidenceLabel as EvidenceKind } from '@/db/types';
import { EVIDENCE_LABELS, EvidenceLabel } from '@/ui';

/**
 * Evidence labels inside tables that scroll sideways (REQUIREMENTS A6).
 *
 * `EvidenceLabel` keeps its screen-reader text absolutely positioned, which escapes a scroll
 * box at 360 px, so table cells use plain visible words instead. Each column gets one label in
 * a legend under the table; when the rows of a column disagree, the column is "mixed" and each
 * figure carries its own word.
 */
export type ColumnEvidence = EvidenceKind | 'mixed';

/** The single label of a column's figures, or `mixed` when they differ. */
export function columnEvidence(labels: EvidenceKind[]): ColumnEvidence {
  if (labels.length === 0) return 'unknown';
  return labels.every((l) => l === labels[0]) ? labels[0]! : 'mixed';
}

/** A short visible evidence word (no absolutely positioned text). */
export function EvidenceText({ kind }: { kind: EvidenceKind }) {
  const { label, meaning } = EVIDENCE_LABELS[kind];
  return (
    <span className="ml-1 whitespace-nowrap font-sans text-xs font-normal text-slate" title={meaning} data-evidence={kind}>
      {label}
    </span>
  );
}

/** A cell value, with its own evidence word when its column is mixed. A blank stays blank. */
export function labeled(value: ReactNode, kind: EvidenceKind, column: ColumnEvidence): ReactNode {
  if (value === null || value === undefined || value === '') return null;
  if (column !== 'mixed') return value;
  return (
    <>
      {value}
      <EvidenceText kind={kind} />
    </>
  );
}

/** "Views (platform aggregate): Self-reported · Clicks: Observed …" under a table. */
export function EvidenceLegend({ items }: { items: [string, ColumnEvidence][] }) {
  return (
    <p className="flex flex-wrap gap-x-4 gap-y-1">
      {items.map(([label, kind]) => (
        <span key={label} className="inline-flex items-center gap-1.5">
          {label}: {kind === 'mixed' ? <span className="text-slate">mixed, shown on each figure</span> : <EvidenceLabel kind={kind} />}
        </span>
      ))}
    </p>
  );
}
