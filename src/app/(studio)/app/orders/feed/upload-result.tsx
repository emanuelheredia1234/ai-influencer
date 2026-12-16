'use client';

import { Callout, useActionResult } from '@/ui';
import type { FeedUploadResult } from './actions';

/** What the last upload changed, and which rows were skipped. */
export function UploadResult() {
  const result = useActionResult<FeedUploadResult>();
  if (!result?.ok) return null;
  const { created, updated, unchanged, skipped } = result.data;
  return (
    <Callout tone={skipped.length > 0 ? 'warning' : 'success'} live="polite" title={`Report imported: ${created} new, ${updated} updated, ${unchanged} unchanged`}>
      {skipped.length > 0 ? (
        <ul className="mt-1 list-disc pl-5 text-sm leading-5">
          {skipped.map((s) => (
            <li key={s.line}>
              Line {s.line}: {s.message}
            </li>
          ))}
        </ul>
      ) : (
        'Every row was read.'
      )}
    </Callout>
  );
}
