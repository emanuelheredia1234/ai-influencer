'use client';

import { Callout, CopyButton, useActionResult } from '@/ui';
import type { ConnectLinkCreated } from './actions';

/** Shows the connect link the enclosing ActionForm just created. It is not stored anywhere. */
export function ConnectLinkResult() {
  const result = useActionResult<ConnectLinkCreated>();
  if (!result?.ok) return null;
  const { url, simulated } = result.data;
  if (simulated) {
    return (
      <Callout tone="success" live="polite" title="Accounts connected in the simulator">
        The simulator connects the chosen platforms at once. Nothing reaches a real social account.
      </Callout>
    );
  }
  return (
    <Callout tone="success" live="polite" title="Connect link ready">
      <p>Open it on the device where you are signed in to the social accounts. It works for 48 hours. Then press “Check accounts”.</p>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
        <a href={url} target="_blank" rel="noopener noreferrer" className="num min-w-0 flex-1 rounded-lg border border-done-line bg-white px-3 py-2 text-sm text-violet underline [overflow-wrap:anywhere]">
          Open the Upload-Post connect page
        </a>
        <CopyButton value={url} label="Copy link" />
      </div>
    </Callout>
  );
}
