import { cx } from '@/ui';
import { CtaPair, INVITATION_LINE } from './hero';
import { BrandMark, Lines, SampleTag, Wrap } from './ui';

/**
 * The two glows of the last band (violet bottom left, a little mint bottom right). They are
 * circles that stay inside the band and fade out above its bottom edge, so the seam with the
 * footer stays clean at every width.
 */
const FINAL_GLOW =
  'bg-[radial-gradient(circle_560px_at_25%_95%,rgba(79,61,184,.5),transparent_70%),radial-gradient(circle_420px_at_80%_90%,rgba(166,240,207,.16),transparent_70%)] [mask-image:linear-gradient(to_bottom,#000_55%,transparent)]';

const KICKER = 'font-mono text-xs font-medium uppercase leading-[1.4] tracking-[0.1em] text-mint';
const TITLE = 'mx-auto mt-3.5 font-display text-[clamp(2.375rem,1.3rem+3.9vw,4.5rem)] font-bold leading-none tracking-[-0.04em]';
const BODY = 'mx-auto mt-5 max-w-[34em] text-[clamp(1.0625rem,1rem+0.35vw,1.25rem)] leading-[1.55] text-(--lp-on-ink-muted)';

/**
 * The last call to action, on ink. With sign-up open it invites the visitor to bring a product;
 * with sign-up closed it does not invite at all: it tells members where to sign in and everyone
 * else that accounts are by invitation.
 */
export function FinalCall({ signupOpen }: { signupOpen: boolean }) {
  return (
    <section aria-labelledby="final-title" className="on-dark relative overflow-clip bg-ink py-[clamp(80px,10vw,140px)] text-center text-white">
      <div aria-hidden="true" className={cx('pointer-events-none absolute inset-0', FINAL_GLOW)} />
      <Wrap className="relative">
        <div className="mx-auto max-w-[760px]">
          {signupOpen ? (
            <>
              <p className={KICKER}>Your turn</p>
              <h2 id="final-title" className={TITLE}>
                <Lines lines={['Bring one product.', 'Follow it all the way to the sale.']} />
              </h2>
              <p className={BODY}>
                Start with a PDF, a document or a web page. The campaign preview drafts the offer, proposes a presenter and drafts the
                scripts for your first two videos, and nothing is published or priced until you say so.
              </p>
              <CtaPair signupOpen dark className="mt-8 min-[420px]:justify-center" />
            </>
          ) : (
            <>
              <p className={KICKER}>Members</p>
              <h2 id="final-title" className={TITLE}>
                <Lines lines={['Already invited?', 'Your studio is one sign-in away.']} />
              </h2>
              <p className={BODY}>{INVITATION_LINE}</p>
              <CtaPair signupOpen={false} dark className="mt-8 min-[420px]:justify-center" />
            </>
          )}
        </div>
      </Wrap>
    </section>
  );
}

const FOOTER_LINK =
  '-mx-1 inline-flex min-h-11 items-center rounded-md px-1 font-medium text-white underline decoration-lavender/60 underline-offset-[3px] hover:decoration-mint';

export function SiteFooter({ signupOpen }: { signupOpen: boolean }) {
  return (
    <footer className="on-dark bg-(--lp-ink-deep) pb-[calc(40px+env(safe-area-inset-bottom))] pt-10 text-(--lp-on-ink-muted)">
      <Wrap className="grid gap-5 min-[900px]:grid-cols-[auto_minmax(0,1fr)_auto] min-[900px]:items-center min-[900px]:gap-10">
        <div className="flex items-center gap-3">
          <BrandMark size={28} tile="#2a2559" />
          <p>
            <b className="block font-display text-base font-semibold leading-[1.3] text-white">AI Influencer Studio</b>
            <span className="block text-sm">Product in, campaign out, every sale traced.</span>
          </p>
        </div>
        <p className="max-w-[44em] text-sm leading-[1.55]">
          <SampleTag className="mr-2 align-[0.1em]" />
          Figures marked like this come from the built-in Monday Map example. They are simulated and are not results of real customers.
          Presenters are fictional AI hosts and are always labeled.
        </p>
        <nav aria-label="Account" className="flex flex-wrap gap-x-5 gap-y-1">
          <a href="/login" className={FOOTER_LINK}>
            Sign in
          </a>
          {signupOpen ? (
            <a href="/register" className={FOOTER_LINK}>
              Create your studio
            </a>
          ) : null}
        </nav>
      </Wrap>
    </footer>
  );
}
