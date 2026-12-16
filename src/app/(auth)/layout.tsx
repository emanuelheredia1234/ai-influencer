import type { ReactNode } from 'react';

/** Sign-in, registration and invitation pages: one centered panel on the brand color. */
export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-ink px-4 pb-10 pt-8 sm:justify-center sm:py-12">
      <div className="mx-auto w-full max-w-md">
        <div className="mb-6 flex items-center gap-3">
          <BrandMark />
          <div>
            <p className="font-display text-lg font-semibold leading-6 text-white">AI Influencer Studio</p>
            <p className="text-sm leading-5 text-lavender">Product in, campaign out, every sale traced.</p>
          </div>
        </div>
        <main className="rounded-2xl bg-white p-5 text-ink sm:p-7">{children}</main>
      </div>
    </div>
  );
}

function BrandMark() {
  return (
    <svg viewBox="0 0 64 64" width="44" height="44" aria-hidden="true" focusable="false" className="flex-none">
      <rect width="64" height="64" rx="14" fill="#2a2559" />
      <circle cx="32" cy="32" r="19" fill="none" stroke="#b8acf6" strokeWidth="4" />
      <path d="M27 23.5v17a1.5 1.5 0 0 0 2.3 1.27l13.2-8.5a1.5 1.5 0 0 0 0-2.54l-13.2-8.5A1.5 1.5 0 0 0 27 23.5z" fill="#a6f0cf" />
    </svg>
  );
}
