'use client';

import { Callout, useActionResult } from '@/ui';
import type { ProposalSummary } from './actions';

/** What the enclosing proposal form just produced, including why the count was reduced. */
export function ProposalResult() {
  const result = useActionResult<ProposalSummary>();
  if (!result?.ok) return null;
  const { count, requested, reducedBecause, names } = result.data;
  return (
    <Callout tone={reducedBecause ? 'warning' : 'success'} live="polite" title={`${names.length} ${names.length === 1 ? 'presenter' : 'presenters'} proposed`}>
      <p>{names.join(', ')}. Each one starts as a draft character revision for you to review and approve.</p>
      {reducedBecause ? (
        <p className="mt-1">
          You asked for {requested}; {count} fit. {reducedBecause}
        </p>
      ) : null}
    </Callout>
  );
}
