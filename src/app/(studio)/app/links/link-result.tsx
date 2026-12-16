'use client';

import { Callout, CopyButton, useActionResult } from '@/ui';
import type { LinkCreated } from './actions';

/** Shows the address of the link the enclosing form just created. */
export function LinkResult() {
  const result = useActionResult<LinkCreated>();
  if (!result?.ok) return null;
  return (
    <Callout tone="success" live="polite" title={`Link ${result.data.code} is ready`}>
      <div className="mt-1 flex flex-col gap-2 sm:flex-row sm:items-center">
        <code className="num min-w-0 flex-1 rounded-lg border border-done-line bg-white px-3 py-2 text-sm [overflow-wrap:anywhere]">{result.data.url}</code>
        <CopyButton value={result.data.url} label="Copy link" />
      </div>
      <p className="mt-2 text-sm">Open it on your phone once before you post it.</p>
    </Callout>
  );
}
