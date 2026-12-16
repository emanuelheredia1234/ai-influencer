import { SiteFooter, FinalCall } from './closing';
import { YouDecide } from './decide';
import { Questions } from './faq';
import { SiteHeader } from './header';
import { Hero } from './hero';
import { ChapterMoney } from './money';
import { Sprite } from './sprite';
import { StoryChapters } from './story';
import { LANDING_VARS } from './tokens';
import { TryIt } from './try-it';
import { CtaLink } from './ui';

export interface LandingProps {
  /** Sign-up is open to the public (`ALLOW_SIGNUP`): offer "Create your studio", else only "Sign in". */
  signupOpen: boolean;
  /** The deployment seeds the sample workspaces (`SEED_DEMO`): mention them. */
  samples: boolean;
  /** The sample workspaces' public pages exist (their seed has finished): link them. */
  samplePages: boolean;
}

/**
 * On a phone with sign-up open, "Create your studio" rides along at the bottom of the screen from
 * chapter 01 to the questions. It is `position: sticky` at the end of the story's wrapper, so it
 * slides in as chapter 01 arrives and leaves before the last call to action and the footer: no
 * script and no animation, so it behaves the same with reduced motion. From 560 px the header
 * carries the button instead.
 */
function PhoneBar() {
  return (
    <div className="lp-bar sticky bottom-0 z-40 border-t border-line bg-mist/92 px-5 pb-[calc(12px+env(safe-area-inset-bottom))] pt-3 backdrop-blur-md backdrop-saturate-150 min-[560px]:hidden">
      <CtaLink href="/register" arrow className="w-full">
        Create your studio
      </CtaLink>
    </div>
  );
}

/**
 * The public landing page: one sample planner followed from file to sale in six chapters,
 * then what the owner controls, how to try it, questions and the last call to action.
 * Server-rendered only; no client component, no request to another host. The class `lp` scopes
 * the page's few global rules (src/app/globals.css).
 */
export function Landing({ signupOpen, samples, samplePages }: LandingProps) {
  return (
    <div className="lp bg-mist text-ink" style={LANDING_VARS}>
      <Sprite />
      <SiteHeader signupOpen={signupOpen} />
      <main id="main" tabIndex={-1} className="focus:outline-none">
        <Hero signupOpen={signupOpen} />
        <div className="relative">
          <StoryChapters />
          <ChapterMoney signupOpen={signupOpen} />
          <YouDecide />
          <TryIt signupOpen={signupOpen} samples={samples} samplePages={samplePages} />
          <Questions />
          {signupOpen ? <PhoneBar /> : null}
        </div>
        <FinalCall signupOpen={signupOpen} />
      </main>
      <SiteFooter signupOpen={signupOpen} />
    </div>
  );
}
