import { BrandMark, CtaLink, Wrap } from './ui';

const NAV = [
  { href: '#story', label: 'How it works' },
  { href: '#chapter-6', label: 'Sample results' },
  { href: '#control', label: 'You decide' },
  { href: '#faq', label: 'Questions' },
] as const;

/** Skip link, reading progress and the sticky header. */
export function SiteHeader({ signupOpen }: { signupOpen: boolean }) {
  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-2.5 focus:z-[100] focus:rounded-[10px] focus:bg-ink focus:px-4 focus:py-2.5 focus:font-semibold focus:text-white focus:no-underline focus:outline-mint"
      >
        Skip to content
      </a>
      <div
        aria-hidden="true"
        className="lp-progress pointer-events-none fixed inset-x-0 top-0 z-[70] h-[3px] origin-left scale-x-0 bg-linear-to-r from-violet via-lavender via-55% to-mint print:hidden"
      />
      <header className="sticky top-0 z-50 border-b border-[rgba(205,209,220,.6)] bg-mist/88 backdrop-blur-md backdrop-saturate-150">
        <Wrap className="flex min-h-[60px] items-center gap-3 sm:min-h-16">
          <a
            href="#top"
            className="mr-auto inline-flex min-h-11 items-center gap-2.5 rounded-lg font-display text-[0.9375rem] font-semibold leading-[1.1] tracking-[-0.01em] text-ink no-underline sm:text-base"
          >
            <BrandMark size={32} />
            AI Influencer Studio
          </a>
          <nav aria-label="On this page" className="mr-3 hidden gap-0.5 min-[980px]:flex">
            {NAV.map((item) => (
              <a
                key={item.href}
                href={item.href}
                className="inline-flex min-h-11 items-center rounded-lg px-3 text-[0.9375rem] font-medium text-slate no-underline transition-[color,background-color,border-color] duration-150 hover:bg-ink/5 hover:text-ink"
              >
                {item.label}
              </a>
            ))}
          </nav>
          <div className="flex items-center gap-1.5">
            <CtaLink href="/login" variant="ghost" size="sm">
              Sign in
            </CtaLink>
            {signupOpen ? (
              <span className="hidden min-[560px]:contents">
                <CtaLink href="/register" size="sm">
                  Create your studio
                </CtaLink>
              </span>
            ) : null}
          </div>
        </Wrap>
      </header>
    </>
  );
}
