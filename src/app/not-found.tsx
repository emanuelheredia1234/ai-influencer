import type { Metadata } from 'next';
import { LinkButton } from '@/ui';

export const metadata: Metadata = { title: 'Page not found' };

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center px-5 py-10">
      <p className="eyebrow text-slate">Error 404</p>
      <h1 className="mt-1 text-2xl font-semibold leading-8 text-ink">This page does not exist</h1>
      <p className="mt-2 text-[0.9375rem] leading-6 text-slate">
        The address may be mistyped, or the record it pointed to was removed or belongs to another workspace.
      </p>
      <div className="mt-5 flex flex-wrap gap-2">
        <LinkButton href="/app">Go to the console</LinkButton>
        <LinkButton href="/login" variant="secondary">
          Sign in
        </LinkButton>
      </div>
    </main>
  );
}
