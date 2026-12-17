'use client';

import { useId, useState, type ReactNode } from 'react';
import { ConfirmButton } from '@/ui';
import { requestTrainingAction } from './actions';

export interface TrainingChoice {
  assetId: string;
  label: string;
}

/**
 * Keep the portraits that show the same face, then train a Soul ID on them (a paid step: the
 * confirmation shows its quote). Every portrait starts kept; untick the ones that drift.
 */
export function TrainingForm({
  presenterId,
  versionId,
  choices,
  min,
  canOpen,
  quote,
  canQuote,
}: {
  presenterId: string;
  versionId: string;
  choices: TrainingChoice[];
  min: number;
  canOpen: boolean;
  /** The confirmation's body: what it reserves (rendered on the server). */
  quote: ReactNode;
  canQuote: boolean;
}) {
  const [kept, setKept] = useState<string[]>(() => choices.map((c) => c.assetId));
  const legend = useId();
  const toggle = (assetId: string, on: boolean) => setKept((list) => (on ? [...new Set([...list, assetId])] : list.filter((a) => a !== assetId)));
  return (
    <div className="space-y-3">
      <fieldset aria-labelledby={legend}>
        <p id={legend} className="text-sm font-semibold text-ink">
          Portraits to train on ({kept.length} kept, at least {min})
        </p>
        <ul className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-6">
          {choices.map((c) => (
            <li key={c.assetId} className="min-w-0">
              <label className="flex cursor-pointer flex-col gap-1">
                {canOpen ? (
                  // eslint-disable-next-line @next/next/no-img-element -- a private generated still, streamed by /api/media
                  <img src={`/api/media/${c.assetId}`} alt="" width={96} height={171} loading="lazy" className="block aspect-[9/16] h-auto w-full rounded border border-line bg-mist object-cover" />
                ) : null}
                <span className="flex min-h-11 items-center gap-2 text-sm text-ink">
                  <input type="checkbox" className="size-5 flex-none accent-violet" checked={kept.includes(c.assetId)} onChange={(e) => toggle(c.assetId, e.target.checked)} />
                  {c.label}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <ConfirmButton
        action={() => requestTrainingAction(presenterId, versionId, kept)}
        title={`Train the identity on ${kept.length} portraits?`}
        body={quote}
        confirmLabel="Reserve and train"
        variant="secondary"
        disabled={!canQuote || kept.length < min}
      >
        Train the identity
      </ConfirmButton>
    </div>
  );
}
