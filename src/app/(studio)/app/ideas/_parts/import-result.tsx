'use client';

import type { ImportSummary } from '../actions';
import { Callout, useActionResult } from '@/ui';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What an import did: counts only, never the removed values. */
export function ImportResult() {
  const result = useActionResult<ImportSummary>();
  if (!result?.ok) return null;
  const r = result.data;
  const removed = r.removed.name + r.removed.email + r.removed.phone + r.removed.link + r.removed.handle + r.removed.address;
  return (
    <Callout tone="success" title={`Imported ${plural(r.imported, 'request')}`} live="polite">
      {removed > 0 ? `Removed ${plural(removed, 'name or contact detail', 'names and contact details')} before storing. ` : 'No names or contact details were found. '}
      {r.duplicates > 0 ? `${plural(r.duplicates, 'request was', 'requests were')} already here. ` : ''}
      {r.notPermitted > 0 ? `${plural(r.notPermitted, 'request has', 'requests have')} no permission and stay out of the analysis. ` : ''}
      {r.grouping ? `Grouped ${plural(r.grouping.linked, 'request')} into themes.` : ''}
    </Callout>
  );
}
