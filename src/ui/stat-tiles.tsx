import type { ReactNode } from 'react';
import type { EvidenceLabel as EvidenceKind } from '@/db/types';
import { cx } from './cx';
import { EvidenceLabel } from './evidence-label';
import { BLANK } from './money';

export interface StatTile {
  /** What the number is, e.g. "Paid orders". */
  label: string;
  /** The number, already formatted (use Money for amounts). `null` shows the blank mark. */
  value: ReactNode;
  /** One short line under the number: the basis or the comparison, e.g. "16 of 18". */
  hint?: ReactNode;
  /** How the number was obtained. Shown under the hint. */
  evidence?: EvidenceKind;
  /** `dark` draws the tile in navy, for the one headline figure. */
  tone?: 'plain' | 'dark' | 'wash';
}

/** A row of headline numbers: two across on a phone, up to four across on a wide screen. */
export function StatTiles({ tiles, className }: { tiles: StatTile[]; className?: string }) {
  return (
    <dl className={cx('grid grid-cols-2 gap-3', tiles.length >= 4 ? 'lg:grid-cols-4' : tiles.length === 3 ? 'sm:grid-cols-3' : '', className)}>
      {tiles.map((tile) => {
        const dark = tile.tone === 'dark';
        const missing = tile.value === null || tile.value === undefined || tile.value === '';
        return (
          <div
            key={tile.label}
            className={cx(
              'flex min-w-0 flex-col-reverse justify-end rounded-xl border p-4',
              dark ? 'on-dark border-ink bg-ink text-white' : tile.tone === 'wash' ? 'border-line bg-wash' : 'border-line bg-white',
            )}
          >
            <dd className="min-w-0">
              {/* A Money element inside takes the tile's heading face instead of the mono one. */}
              <div
                className={cx(
                  'font-display text-2xl font-semibold leading-8 [overflow-wrap:anywhere] sm:text-[1.75rem] sm:leading-9 [&_.num]:[font-family:inherit]',
                  dark ? 'text-mint [&_.num]:text-mint' : 'text-ink',
                )}
              >
                {missing ? <span title="No value">{BLANK}</span> : tile.value}
              </div>
              {tile.hint ? <div className={cx('mt-0.5 text-sm leading-5', dark ? 'text-lavender' : 'text-slate')}>{tile.hint}</div> : null}
              {tile.evidence ? <EvidenceLabel kind={tile.evidence} onDark={dark} className="mt-1.5 block" /> : null}
            </dd>
            <dt className={cx('eyebrow mb-1.5', dark ? 'text-lavender' : 'text-slate')}>{tile.label}</dt>
          </div>
        );
      })}
    </dl>
  );
}
