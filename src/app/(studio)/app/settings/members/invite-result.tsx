'use client';

import { Callout, CopyButton, useActionResult } from '@/ui';
import type { InviteCreated } from './actions';

/** Shows the link of the invitation the enclosing ActionForm just created. */
export function InviteResult() {
  const result = useActionResult<InviteCreated>();
  if (!result?.ok) return null;
  const { email, link, expiresOn } = result.data;
  return (
    <Callout tone="success" live="polite" title={`Invitation for ${email} is ready`}>
      <p>
        The studio does not email it. Send this link to them yourself. It works once, expires on {expiresOn}, and is shown only
        now.
      </p>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
        <code data-invite-link="true" className="num min-w-0 flex-1 rounded-lg border border-done-line bg-white px-3 py-2 text-sm [overflow-wrap:anywhere]">
          {link}
        </code>
        <CopyButton value={link} label="Copy link" />
      </div>
    </Callout>
  );
}
