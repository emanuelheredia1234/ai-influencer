import { Chip } from '@/ui';
import { Band } from './chapter';
import { CtaPair } from './hero';
import { Disclosure, Panel, PanelBar, SectionHead, Vignette } from './ui';

/**
 * The public pages of the two sample workspaces (src/server/demo/comparison.ts, seed.ts). The
 * one whose checkout works comes first; the Monday Map page shows a hold in action: its checkout
 * waits while the price mismatch of chapter 02 is held.
 */
export const SAMPLE_PAGES = [
  {
    href: '/p/monday-map-comparison-sample',
    label: 'Try the test checkout',
    note: 'The presenter comparison’s sample page, open for a simulated purchase through the test checkout.',
  },
  {
    href: '/p/monday-map-sample',
    label: 'See a page on hold',
    note: 'The page from chapter 05: its checkout waits while the price mismatch is held.',
  },
] as const;

const CONNECTIONS = [
  { role: 'Publishing', name: 'Upload-Post', mode: 'Simulator' },
  { role: 'Payments', name: 'Stripe', mode: 'Simulator, with a test checkout' },
  { role: 'Model', name: 'Language model', mode: 'Simulator' },
  { role: 'Email', name: 'Delivery email', mode: 'Test outbox: kept, not sent' },
  { role: 'AI presenter', name: 'Higgsfield or Grok (xAI)', mode: 'Simulator' },
] as const;

const PARAGRAPH = 'mt-4 max-w-[36em] text-[1.0625rem] leading-[1.65] text-slate max-[420px]:text-base';

function ConnectionList() {
  return (
    <ul>
      {CONNECTIONS.map((connection) => (
        <li
          key={connection.role}
          className="grid gap-y-0.5 border-b border-line py-3 first:pt-0 last:border-b-0 last:pb-0 min-[560px]:grid-cols-[minmax(0,1fr)_auto] min-[560px]:items-center min-[560px]:gap-x-3"
        >
          <span className="font-mono text-[0.6875rem] font-medium uppercase leading-[1.4] tracking-[0.08em] text-slate">{connection.role}</span>
          <span className="font-display text-base font-semibold leading-[1.3] min-[560px]:col-start-1">{connection.name}</span>
          <span className="mt-1 inline-flex items-center gap-[7px] font-mono text-xs font-medium uppercase leading-[1.4] tracking-[0.05em] text-done before:size-2 before:flex-none before:rounded-full before:bg-mint before:shadow-[0_0_0_3px_var(--color-done-tint)] min-[560px]:col-start-2 min-[560px]:row-span-2 min-[560px]:row-start-1 min-[560px]:mt-0 min-[560px]:justify-end min-[560px]:text-right">
            {connection.mode}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Simulators and, when the deployment seeds them, the sample workspaces and (once they exist)
 * their public pages. With sign-up closed the section describes rather than invites: no "Try"
 * and no button.
 */
export function TryIt({ signupOpen, samples, samplePages }: { signupOpen: boolean; samples: boolean; samplePages: boolean }) {
  return (
    <Band id="try" labelledBy="try-title" tone="wash">
      <div className="grid items-center gap-7 min-[900px]:grid-cols-2 min-[900px]:gap-14">
        <div className="min-w-0">
          <SectionHead
            kicker={signupOpen ? 'Before you connect anything' : 'Before anything is connected'}
            title={signupOpen ? 'Try every step with nothing real at stake.' : 'Every step works with nothing real at stake.'}
            id="try-title"
          />
          <p className={PARAGRAPH}>
            Built-in simulators stand in for Upload-Post, Stripe, the language model, email and the realistic AI presenter, so nothing is posted, charged or sent until
            {signupOpen ? ' you connect your own accounts.' : ' the owner connects their own accounts.'}
          </p>
          {samples ? (
            <p className="mt-3.5 max-w-[36em] text-[1.0625rem] leading-[1.65] text-slate max-[420px]:text-base">
              {signupOpen ? 'Your account' : 'Every account'} also opens two read-only sample workspaces, “Monday Map (sample)” and
              “Presenter comparison (sample)”, with every screen marked{' '}
              <span className="eyebrow inline-block rounded bg-review px-1.5 align-[0.1em] text-white">Sample data</span>.
            </p>
          ) : null}
          {samples && samplePages ? (
            <ul aria-label="Public sample pages" className="mt-5 grid max-w-[36em] gap-2">
              {SAMPLE_PAGES.map((page) => (
                <li key={page.href}>
                  {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a plain link on purpose: the landing page ships no client component */}
                  <a
                    href={page.href}
                    className="group flex min-h-11 flex-col rounded-[14px] border border-line bg-white/75 px-3.5 py-2.5 no-underline transition-[color,background-color,border-color] duration-150 hover:border-violet hover:bg-white"
                  >
                    <span className="font-display text-[0.9375rem] font-semibold text-violet-deep underline decoration-lavender underline-offset-[3px] group-hover:decoration-violet">
                      {page.label}
                    </span>
                    <span className="mt-0.5 text-sm text-slate">
                      <span className="font-mono text-[0.8125rem] text-ink">{page.href}</span> · {page.note}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
          {signupOpen ? <CtaPair signupOpen className="mt-7" /> : null}
        </div>

        <Vignette className="max-sm:hidden" caption="Illustration of the connections screen. Each one switches to your own account when you connect it.">
          <Panel>
            <PanelBar title="Connections">
              <Chip tone="neutral">No keys yet</Chip>
            </PanelBar>
            <ConnectionList />
          </Panel>
        </Vignette>
        <Disclosure className="sm:hidden" summary="Connections: five simulators, no keys yet">
          <div className="rounded-[20px] border border-line bg-white p-4">
            <ConnectionList />
          </div>
          <p className="mt-3 text-sm leading-normal text-slate">Each one switches to your own account when you connect it.</p>
        </Disclosure>
      </div>
    </Band>
  );
}
