'use client';

import { useEffect } from 'react';
import { Button } from '@/ui';

/** Fallback for an unexpected error outside the console. The console has its own. */
export default function RootError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest = error instanceof Error ? (error as Error & { digest?: string }).digest : undefined;
  return (
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center px-5 py-10">
      <p className="eyebrow text-slate">Error</p>
      <h1 className="mt-1 text-2xl font-semibold leading-8 text-ink">This page could not be loaded</h1>
      <p className="mt-2 text-[0.9375rem] leading-6 text-slate">
        Something failed on our side. Try again. If it keeps happening, the database may be unreachable.
      </p>
      {digest ? <p className="num mt-2 text-xs text-slate">Reference: {digest}</p> : null}
      <div className="mt-5">
        <Button onClick={() => retry()}>Try again</Button>
      </div>
    </main>
  );
}
