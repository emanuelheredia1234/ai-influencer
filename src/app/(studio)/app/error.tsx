'use client';

import { useEffect } from 'react';
import { Button, Callout, LinkButton } from '@/ui';

/** An unexpected error on a console page. The navigation around it keeps working. */
export default function ConsoleError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest = error instanceof Error ? (error as Error & { digest?: string }).digest : undefined;
  return (
    <div className="max-w-2xl">
      <p className="eyebrow text-slate">Error</p>
      <h1 className="mt-1 text-2xl font-semibold leading-8 text-ink">This page could not be loaded</h1>
      <Callout tone="held" className="mt-4" title="Something failed on our side">
        Try again. If you were in the middle of an action, check Activity before repeating it: it lists what was recorded.
        {digest ? <span className="num mt-1 block text-xs text-slate">Reference: {digest}</span> : null}
      </Callout>
      <div className="mt-5 flex flex-wrap gap-2">
        <Button onClick={() => retry()}>Try again</Button>
        <LinkButton href="/app" variant="secondary">
          Go to Home
        </LinkButton>
      </div>
    </div>
  );
}
