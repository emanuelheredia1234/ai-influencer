'use client';

import type { SignupOutcome } from '@/server/creation';
import { Callout, useActionResult } from '@/ui';

/** What the visitor sees after signing up. Says nothing about whether the address was known before. */
export function SignupResult() {
  const result = useActionResult<SignupOutcome>();
  if (!result?.ok) return null;
  return (
    <Callout tone="success" title="Thank you" live="polite">
      {result.data.fullRequestRecorded ? 'You are on the list, and we noted that you want the full product.' : 'You are on the list.'} We will only email you about
      this product.
    </Callout>
  );
}
