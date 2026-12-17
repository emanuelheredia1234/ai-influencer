import type { ReactNode } from 'react';
import { Chip, cx } from '@/ui';
import { Body, Chapter, Lede } from './chapter';
import { PILOT_FIGURES, QUEUE_ITEMS } from './figures';
import { Disclosure, FakeButton, Icon, Lines, Panel, PanelBar, SampleTag, Vignette } from './ui';
import { STORYBOARD, StoryboardFrame } from './video';

const p = PILOT_FIGURES;
const MONO_LABEL = 'font-mono text-[0.6875rem] font-medium uppercase leading-[1.4] tracking-[0.08em]';
const CODE = 'rounded-md bg-wash px-[7px] font-mono text-[0.8125rem] font-medium leading-[1.6] text-violet-deep [overflow-wrap:anywhere]';
const FLAG = 'whitespace-nowrap rounded-md bg-wash px-[7px] font-mono text-xs font-medium leading-[1.6] text-violet-deep';

/* ───────────────────────────── 01 · The product ───────────────────────────── */

function PageRef({ children }: { children: ReactNode }) {
  return <span className="self-start rounded-md bg-wash px-[7px] font-mono text-xs font-medium leading-[1.5] text-violet-deep">{children}</span>;
}

function OfferRow({ label, children, page }: { label: string; children: ReactNode; page?: string }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 border-t border-line py-2.5 sm:grid-cols-[130px_minmax(0,1fr)_auto] sm:items-baseline">
      <dt className={cx('col-span-2 text-slate sm:col-span-1', MONO_LABEL)}>{label}</dt>
      <dd className="text-[0.9375rem] leading-[1.45] text-ink">{children}</dd>
      {page ? (
        <dd>
          <PageRef>{page}</PageRef>
        </dd>
      ) : null}
    </div>
  );
}

const SOURCES = [
  { label: 'PDF', icon: 'file', on: true },
  { label: 'DOCX', icon: 'file', on: false },
  { label: 'Pasted text', icon: 'pen', on: false },
  { label: 'Public web page', icon: 'globe', on: false },
] as const;

function ChapterProduct() {
  return (
    <Chapter
      n={1}
      kicker="The product"
      tone="white"
      align="center"
      title="Meet Monday Map, a weekly planner PDF."
      copy={
        <>
          <Lede>Monday Map is the sample product built into the studio: a six-page printable weekly planner, edition&nbsp;2, sold as a <span className="whitespace-nowrap">one-time download</span>.</Lede>
          <Body>
            Bring yours the same way. Upload a PDF or a DOCX, paste the text, or point the studio at a public web page, which it fetches
            safely from public addresses only.
          </Body>
          <Body wide>
            It reads the source and drafts your offer: what’s inside, the price, who it might be for and the questions buyers will ask.
            Every fact keeps the page it came from.
          </Body>
          <div data-sample-scope="" className="mt-[30px]">
            <dl className="grid grid-cols-3 border-t border-(--lp-line-strong)">
              {[
                { value: p.price, label: 'one-time download' },
                { value: '6', label: 'printable pages' },
                { value: 'p.4', label: 'public sample page' },
              ].map((fact, index) => (
                <div key={fact.label} className={cx('flex min-w-0 flex-col-reverse justify-end gap-1.5 pt-4', index > 0 ? 'border-l border-(--lp-line-strong) pl-3.5' : 'pr-2.5')}>
                  <dt className="text-[0.8125rem] leading-[1.35] text-slate">{fact.label}</dt>
                  <dd className="font-sans text-[clamp(2.25rem,1.55rem+2.4vw,3.375rem)] font-semibold leading-none tracking-[-0.03em] text-ink">{fact.value}</dd>
                </div>
              ))}
            </dl>
            <SampleTag className="mt-3.5" />
          </div>
          <div className="mt-7 flex gap-3.5 rounded-[20px] border border-dashed border-lavender bg-wash p-4">
            <span aria-hidden="true" className="grid size-10 flex-none place-items-center rounded-xl bg-violet text-white">
              <Icon name="flask" className="size-5" />
            </span>
            <p className="text-[0.9375rem] leading-[1.55] text-slate">
              <strong className="font-semibold text-ink">No product yet?</strong> Test demand with a sample first. The studio counts interest
              first, paid orders after launch.
            </p>
          </div>
        </>
      }
    >
      <Vignette caption="Illustration of the studio’s first read of the sample planner. Audience lines stay marked as hypotheses until you confirm them.">
        <Panel sample>
          <PanelBar title="New campaign · Promote a product">
            <SampleTag />
          </PanelBar>
          <ul aria-label="Sources the studio reads" className="flex flex-wrap gap-1.5">
            {SOURCES.map((source) => (
              <li
                key={source.label}
                className={cx(
                  'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-[5px] text-[0.8125rem] font-medium',
                  source.on ? 'border-violet bg-wash text-violet-deep' : 'border-line bg-mist text-slate',
                )}
              >
                <Icon name={source.icon} className="size-[15px]" />
                {source.label}
              </li>
            ))}
          </ul>
          <div className="mt-3.5 flex items-center gap-3 rounded-[14px] border border-dashed border-lavender bg-linear-to-b from-white to-wash p-3">
            <span aria-hidden="true" className="grid size-10 flex-none place-items-center rounded-[10px] bg-ink text-mint">
              <Icon name="file" className="size-5" />
            </span>
            <p className="min-w-0 flex-1 font-display text-[0.9375rem] font-semibold leading-[1.3]">
              <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                Monday Map.pdf <Chip tone="done">Current</Chip>
              </span>
              <span className="mt-0.5 block whitespace-nowrap font-mono text-xs font-normal leading-[1.35] text-slate">6 pages · edition 2</span>
            </p>
          </div>
          <p className={cx('mb-2 mt-[18px] text-slate', MONO_LABEL)}>The offer, with page references</p>
          <dl>
            <OfferRow label="Price" page="p.1">
              {p.price} USD, one-time download
            </OfferRow>
            <OfferRow label="Inside" page="p.2">
              Cover, instructions, monthly overview, weekly grid, grocery list, notes
            </OfferRow>
            <OfferRow label="Might be for">
              People who plan the week’s dinners and errands in one sitting <Chip tone="review" className="ml-1 align-[0.1em]">Hypothesis</Chip>
            </OfferRow>
            <OfferRow label="A buyer may ask">Will it print on my paper size?</OfferRow>
            <OfferRow label="Best preview" page="p.4">
              Page 4, the weekly grid
            </OfferRow>
          </dl>
        </Panel>
      </Vignette>
    </Chapter>
  );
}

/* ───────────────────────────── 02 · The evidence ───────────────────────────── */

/** A small drawing of the top of page 4 with the Dinner and Errands headers marked. */
function MiniGrid() {
  const cell = 'min-h-[4.2em] border-t border-[#9aa1b2]';
  const lines = 'lp-ruled-mini';
  return (
    <span
      aria-hidden="true"
      className="block w-full rounded-lg border border-line bg-white px-[1.8em] pb-[1.2em] pt-[1.6em] font-sans text-[3.4px] text-ink shadow-[0_1px_2px_rgba(27,23,64,.06),0_2px_8px_rgba(27,23,64,.05)] min-[520px]:text-[6px]"
    >
      <span className="block font-display text-[1.9em] font-bold leading-[1.1]">Weekly grid</span>
      <span className="mb-[0.7em] mt-[0.55em] block h-[0.16em] bg-violet" />
      <span className="grid grid-cols-[19%_40.5%_40.5%] border border-[#9aa1b2]">
        <span className="bg-ink px-[0.55em] py-[0.45em] text-[1.15em] font-bold text-white">Day</span>
        <span className="relative bg-violet px-[0.55em] py-[0.45em] text-[1.15em] font-bold text-white after:pointer-events-none after:absolute after:-inset-x-[0.2em] after:-inset-y-[0.35em] after:rounded-[0.4em] after:border-[0.25em] after:border-mint">
          Dinner
        </span>
        <span className="relative bg-violet px-[0.55em] py-[0.45em] text-[1.15em] font-bold text-white after:pointer-events-none after:absolute after:-inset-y-[0.35em] after:-right-[0.2em] after:left-0 after:rounded-[0.4em] after:border-[0.25em] after:border-l-0 after:border-mint">
          Errands
        </span>
        {['Monday', 'Tuesday', 'Wednesday'].flatMap((day, index) => {
          const alt = index === 1 ? 'bg-mist' : '';
          return [
            <span key={day} className={cx(cell, alt, 'px-[0.4em] py-[0.5em] text-[0.92em] font-bold')}>
              {day}
            </span>,
            <span key={`${day}-d`} className={cx(cell, alt, lines, 'border-l')} />,
            <span key={`${day}-e`} className={cx(cell, alt, lines, 'border-l')} />,
          ];
        })}
      </span>
      <span className="mt-[0.9em] block text-center text-[0.95em] text-slate">Monday Map · Edition 2 · Page 4 of 6</span>
    </span>
  );
}

function Claim({ text, children, tone = 'plain' }: { text: ReactNode; children: ReactNode; tone?: 'plain' | 'pinned' }) {
  return (
    <li className={cx('rounded-[14px] border bg-white px-3.5 py-3', tone === 'pinned' ? 'border-violet shadow-[0_0_0_3px_rgba(79,61,184,.1)]' : 'border-line')}>
      <p className="font-display text-base font-semibold leading-[1.35] text-ink">{text}</p>
      {children}
    </li>
  );
}

function ClaimMeta({ children }: { children: ReactNode }) {
  return <p className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-sm leading-[1.45] text-slate">{children}</p>;
}

const STRUCK = 'font-medium text-slate line-through decoration-[rgba(155,28,28,.7)] decoration-2';

function ChapterEvidence() {
  return (
    <Chapter
      n={2}
      kicker="The evidence"
      tone="wash"
      flip
      title={<Lines lines={['Every claim gets a source.', 'The rest get cut.']} />}
      copy={
        <>
          <Lede>Before a word is scripted, the studio lists what a video could say and checks each line against your file.</Lede>
          <Body>
            Supported claims link to the exact page. A claim with no supporting passage can’t be approved, not even by you. Outcomes
            without customer or study evidence are removed, and a fictional presenter never tells a personal story: that line becomes a
            demonstration.
          </Body>
          <blockquote className="my-[1.6em] border-l-[3px] border-violet py-1 pl-[22px]">
            <p className="max-w-[18em] font-display text-[clamp(1.375rem,1.1rem+0.9vw,1.75rem)] font-semibold leading-[1.25] tracking-[-0.02em] text-ink">
              A file can show what it contains. It can’t promise what a buyer will achieve.
            </p>
          </blockquote>
          <Body>
            Sources change, too. If the file’s price and the checkout’s price disagree, price copy is held until you decide which is
            right. Only the drafts, posts, links and pages that depend on the price pause. Everything else keeps going.
          </Body>
        </>
      }
    >
      <Vignette caption="Illustration of the claim register for the sample planner: each line a video could say, with the decision and the reason.">
        <Panel sample>
          <PanelBar title="Claim register · Monday Map">
            <SampleTag />
          </PanelBar>
          <ol className="grid gap-2.5">
            <Claim text="“A six-page printable planner.”">
              <ClaimMeta>
                <Chip tone="done">Use</Chip>
                <span>Confirmed PDF page count, edition 2.</span>
              </ClaimMeta>
            </Claim>
            <Claim text="“Plan meals and errands together.”" tone="pinned">
              <ClaimMeta>
                <Chip tone="done">Show the example</Chip>
                <span className={cx('inline-flex items-center gap-1.5 py-0.5', CODE)}>
                  <Icon name="pin" className="size-3.5" />
                  Monday Map.pdf · p.4
                </span>
              </ClaimMeta>
              <div className="mt-3 grid grid-cols-[116px_minmax(0,1fr)] items-center gap-3 min-[520px]:grid-cols-[200px_minmax(0,1fr)]">
                <MiniGrid />
                <p className="text-sm leading-normal text-slate">Page 4 shows both columns; the owner permits previews.</p>
              </div>
            </Claim>
            <Claim text={<s className={STRUCK}>“Save five hours every week.”</s>}>
              <ClaimMeta>
                <Chip tone="held">Remove</Chip>
                <span>No customer or study evidence. Show the layout instead.</span>
              </ClaimMeta>
            </Claim>
            <Claim
              text={
                <>
                  <s className={STRUCK}>“I use this every Sunday.”</s>
                  <span className="mt-1 block">“Watch a Sunday session fill the week.”</span>
                </>
              }
            >
              <ClaimMeta>
                <Chip tone="review">Rewrite as a demonstration</Chip>
                <span>A fictional presenter has no personal history.</span>
              </ClaimMeta>
            </Claim>
          </ol>
        </Panel>
      </Vignette>

      <Vignette caption="Illustration: one row of the owner’s queue. The hold names what changed, where each value came from and what is paused.">
        <Panel sample className="border-l-4 border-l-held">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <Chip tone="held">Held</Chip>
            <p className="font-display text-[1.0625rem] font-semibold leading-[1.3]">Price mismatch</p>
            <SampleTag className="sm:ml-auto" />
          </div>
          <p className="mt-2.5 text-[0.9375rem] leading-normal text-ink">{QUEUE_ITEMS[0].body}</p>
          <div className="mt-4 flex items-center gap-3.5 rounded-[14px] bg-mist px-3.5 py-3">
            <p className="flex flex-col gap-0.5">
              <span className="font-sans text-[1.75rem] font-semibold leading-none tracking-[-0.03em]">{p.price}</span>
              <span className="text-[0.8125rem] text-slate">Monday Map.pdf</span>
            </p>
            <Icon name="arrow" className="size-[22px] text-slate" />
            <p className="flex flex-col gap-0.5">
              <span className="font-sans text-[1.75rem] font-semibold leading-none tracking-[-0.03em] text-held">{p.checkoutPreviewPrice}</span>
              <span className="text-[0.8125rem] text-slate">Checkout preview</span>
            </p>
          </div>
          <ul className="mt-3.5 flex flex-wrap gap-2">
            {[
              { icon: 'pause', text: '2 drafts on hold' },
              { icon: 'pause', text: 'Price copy held' },
              { icon: 'shield', text: 'Fresh approval needed' },
            ].map((effect) => (
              <li key={effect.text} className="inline-flex items-center gap-1.5 rounded-full bg-held-tint px-2.5 py-1 text-[0.8125rem] font-semibold text-held">
                <Icon name={effect.icon as 'pause' | 'shield'} className="size-3.5" />
                {effect.text}
              </li>
            ))}
          </ul>
          <FakeButton className="mt-4">{QUEUE_ITEMS[0].action}</FakeButton>
        </Panel>
      </Vignette>
    </Chapter>
  );
}

/* ───────────────────────────── 03 · The presenter ───────────────────────────── */

function Presenter({
  avatar,
  name,
  role,
  status,
  detail,
  text,
}: {
  avatar: 'av-nora' | 'av-eli';
  name: string;
  role: string;
  status: ReactNode;
  detail: string;
  text: string;
}) {
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] gap-3.5 rounded-[20px] border border-(--lp-ink-line) bg-(--lp-ink-card) p-4">
      <svg aria-hidden="true" focusable="false" viewBox="0 0 48 48" className="size-12 flex-none overflow-hidden rounded-full">
        <use href={`#lp-${avatar}`} />
      </svg>
      <div className="min-w-0">
        <p className="font-display text-lg font-semibold leading-[1.3] text-white">
          {name} <span className="ml-1 font-sans text-[0.9375rem] font-normal text-(--lp-on-ink-muted)">{role}</span>
        </p>
        <p className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          {status}
          <span className="eyebrow inline-flex items-center rounded-md border border-lavender/55 px-2 text-lavender">AI presenter</span>
          <span className="font-mono text-xs uppercase tracking-[0.04em] text-(--lp-on-ink-muted)">{detail}</span>
        </p>
        <p className="mt-2 text-[0.9375rem] leading-[1.55] text-(--lp-on-ink)">{text}</p>
      </div>
    </li>
  );
}

const AUTOMATIC_CHECKS = ['Disclosure label on the first frame', 'Vertical 1080×1920 video', 'Caption timing inside the video', 'Tracked destination link reachable'] as const;
const PERSON_CHECKS = ['Play it muted: the captions carry the whole message', 'Open the destination on a phone: link, price and checkout'] as const;

/** The two groups of the quality review (src/server/creative/quality.ts). */
function QualityChecks({ className }: { className?: string }) {
  return (
    <div className={cx('grid gap-x-5 gap-y-4 sm:grid-cols-2', className)}>
      <div>
        <p className={cx('text-(--lp-on-ink-muted)', MONO_LABEL)}>Automatic checks</p>
        <ul className="mt-2.5 grid gap-2.5">
          {AUTOMATIC_CHECKS.map((check) => (
            <li key={check} className="flex items-start gap-2.5 text-[0.9375rem] leading-[1.45] text-(--lp-on-ink)">
              <Icon name="check" className="mt-px size-5 rounded-full bg-mint/16 p-[3px] text-mint" />
              {check}
            </li>
          ))}
        </ul>
      </div>
      <div>
        <p className={cx('text-(--lp-on-ink-muted)', MONO_LABEL)}>For a person</p>
        <ul className="mt-2.5 grid gap-2.5">
          {PERSON_CHECKS.map((check) => (
            <li key={check} className="flex items-start gap-2.5 text-[0.9375rem] leading-[1.45] text-(--lp-on-ink)">
              <Icon name="circle" className="mt-px size-5 text-lavender" />
              {check}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function ChapterPresenter() {
  return (
    <Chapter
      n={3}
      kicker="The presenter"
      tone="ink"
      align="center"
      title={<Lines lines={['Nora drafts the video.', 'Everyone can see she’s AI.']} />}
      copy={
        <>
          <Lede dark>Pick a presenter for the job. Nora, the organizer, takes a page from blank to filled. Eli, the explainer, suits software walkthroughs.</Lede>
          {/* On a phone the storyboard right below shows the script and the render, so that sentence is left out there. */}
          <Body dark>
            Every presenter is a fictional AI host with versioned character revisions that you approve.
            <span className="max-sm:hidden">
              {' '}
              From your approved claims, the studio writes Nora a twenty-second script and storyboard, then renders a vertical video with
              captions.
            </span>{' '}
            “Ad for Monday Map • AI presenter” sits at the top of every frame, from the first to the last.
          </Body>
          <Body dark>
            With your own Higgsfield or xAI API key, a presenter can also be a realistic, fictional AI person with the same face in every video: you describe the
            look and approve it once. Its shots open and close a video, labeled as AI like every presenter, while the product stays on the page scenes. Without a
            key, the studio draws the page demonstration as before.
          </Body>
          <ul aria-label="Sample presenters" className="mt-7 grid gap-3">
            <Presenter
              avatar="av-nora"
              name="Nora"
              role="The organizer"
              status={<Chip tone="done">Approved</Chip>}
              detail="Character revision 01"
              text="Captions over the weekly grid as it goes from blank to filled."
            />
            <Presenter
              avatar="av-eli"
              name="Eli"
              role="The explainer"
              status={<Chip tone="neutral">Draft</Chip>}
              detail="Fictional AI host"
              text="Labeled screenshots of the software with a short summary."
            />
          </ul>
        </>
      }
    >
      <Vignette dark caption="Illustration of the storyboard: the label and Nora’s name plate stay on every frame, from the first to the last.">
        <div data-sample-scope="" className="rounded-[20px] border border-(--lp-ink-line) bg-(--lp-ink-card) p-[18px] forced-colors:border-[CanvasText]">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <p className="min-w-0 text-balance font-display text-[1.0625rem] font-semibold leading-[1.3] text-white">Worked example storyboard ·&nbsp;20&nbsp;s</p>
            <SampleTag />
          </div>
          <ol className="grid gap-3 sm:grid-cols-4 sm:gap-x-3 sm:gap-y-4">
            {STORYBOARD.map((scene, index) => (
              <li key={scene.time} className="grid min-w-0 grid-cols-[76px_minmax(0,1fr)] items-center gap-x-4 sm:block">
                <StoryboardFrame scene={index as 0 | 1 | 2 | 3} />
                <div className="min-w-0">
                  <p className="font-mono text-xs font-medium leading-[1.3] tracking-[0.04em] text-mint sm:mt-2.5">{scene.time}</p>
                  <p className="mt-1 text-sm leading-[1.45] text-(--lp-on-ink)">“{scene.line}”</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </Vignette>

      <Vignette dark className="max-sm:hidden" caption="Illustration of the quality review of a render.">
        <div className="rounded-[20px] border border-(--lp-ink-line) bg-white/3 p-[18px] forced-colors:border-[CanvasText]">
          <p className="font-display text-[1.0625rem] font-semibold leading-[1.3] text-white">Quality review, before anything is public</p>
          <QualityChecks className="mt-3.5" />
          <p className="mt-4 border-t border-(--lp-ink-line) pt-3.5 text-sm leading-normal text-(--lp-on-ink-muted)">Only an approved render can be posted.</p>
        </div>
      </Vignette>
      <Disclosure dark className="sm:hidden" summary={`Quality review: ${AUTOMATIC_CHECKS.length} automatic checks, ${PERSON_CHECKS.length} for a person`}>
        <QualityChecks />
        <p className="mt-4 border-t border-(--lp-ink-line) pt-3.5 text-sm leading-normal text-(--lp-on-ink-muted)">
          Before anything is public. Only an approved render can be posted.
        </p>
      </Disclosure>
    </Chapter>
  );
}

/* ───────────────────────────── 04 · The release ───────────────────────────── */

function Channel({
  letter,
  tile,
  name,
  note,
  flags,
  status,
}: {
  letter: string;
  tile: string;
  name: string;
  note: string;
  flags?: readonly string[];
  status: ReactNode;
}) {
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 py-3.5">
      <span aria-hidden="true" className={cx('grid size-9 place-items-center rounded-[11px] font-display text-base font-bold text-white', tile)}>
        {letter}
      </span>
      <div className="min-w-0">
        <p className="font-display text-base font-semibold leading-[1.3]">{name}</p>
        <p className="mt-0.5 text-sm leading-[1.45] text-slate">{note}</p>
      </div>
      {status}
      {flags ? (
        <p className="col-span-2 col-start-2 mt-2 flex flex-wrap gap-1.5">
          {flags.map((flag) => (
            <code key={flag} className={FLAG}>
              {flag}=true
            </code>
          ))}
        </p>
      ) : null}
    </li>
  );
}

function ChapterRelease() {
  return (
    <Chapter
      n={4}
      kicker="The release"
      tone="mist"
      flip
      title={<Lines lines={['You approve.', 'Then it goes out.']} />}
      copy={
        <>
          <Lede>
            One approval covers one exact version of a post: the text, the video, the account, the link, the time and the disclosure.
            Change any of it and the approval expires.
          </Lede>
          <Body>
            TikTok and YouTube Shorts posts go out through Upload-Post with the platform’s AI-content flag switched on, right away or on a
            schedule (posting to TikTok needs a paid Upload-Post plan). Direct posting to an account starts only after a private test
            passes there: “only me” on TikTok, a private upload on YouTube. Instagram has no private test mode, so the studio prepares
            the Reel, cover and caption for you to post.
          </Body>
          <Body wide>
            If a platform times out mid-upload, the studio looks for the post before doing anything else. If it still can’t tell, the post
            is held for you. Nothing is sent twice.
          </Body>
        </>
      }
    >
      <Vignette caption="Illustration of the release screen. In the sample workspace, this post went out on a simulated TikTok account.">
        <Panel>
          <PanelBar title="Post · “Plan Thursday dinner first”">
            <Chip tone="done">Approved</Chip>
          </PanelBar>
          <div className="rounded-[14px] bg-mist px-3.5 py-3">
            <p className={cx('text-slate', MONO_LABEL)}>Your approval covers</p>
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {['Post text', 'Video', 'Account', 'Link', 'Time', 'Disclosure'].map((item) => (
                <li
                  key={item}
                  className="inline-flex items-center gap-1.5 rounded-full border border-line bg-white px-2.5 py-[3px] text-[0.8125rem] font-medium before:size-1.5 before:rounded-full before:bg-done"
                >
                  {item}
                </li>
              ))}
            </ul>
          </div>
          <ul className="mt-2">
            <Channel
              letter="T"
              tile="bg-ink"
              name="TikTok"
              note="Private test passed (“only me”)"
              flags={['is_ai_generated', 'is_aigc']}
              status={<Chip tone="done">Published</Chip>}
            />
          </ul>
          <p className={cx('flex items-center gap-3 text-slate after:h-px after:flex-1 after:bg-line before:h-px before:w-3 before:bg-line', MONO_LABEL)}>
            The same video on other channels, each with its own approval
          </p>
          <ul className="divide-y divide-line">
            <Channel
              letter="Y"
              tile="bg-violet"
              name="YouTube Shorts"
              note="Private test passed (private upload)"
              flags={['is_ai_generated', 'containsSyntheticMedia']}
              status={<Chip tone="neutral">Scheduled</Chip>}
            />
            <Channel
              letter="I"
              tile="bg-linear-[145deg] from-violet to-ink-soft"
              name="Instagram"
              note="No private test mode: Reel, cover and caption ready to post"
              status={<Chip tone="neutral">Exported</Chip>}
            />
          </ul>
          <p className="mt-2 flex items-start gap-2 border-t border-line pt-3.5 text-sm leading-normal text-slate">
            <Icon name="shield" className="mt-[0.15em] text-violet" />
            Timed out? Looked up by its request ID. Still unclear? Held for a person, never re-sent.
          </p>
        </Panel>
      </Vignette>
    </Chapter>
  );
}

/* ───────────────────────────── 05 · The trace ───────────────────────────── */

function Step({ name, children, dot = 'plain', last = false }: { name: ReactNode; children?: ReactNode; dot?: 'plain' | 'paid' | 'credit'; last?: boolean }) {
  return (
    <li className={cx('relative pl-[34px]', last ? '' : 'pb-5 before:absolute before:bottom-0.5 before:left-2 before:top-[22px] before:w-0.5 before:rounded-sm before:bg-lavender')}>
      <span
        aria-hidden="true"
        className={cx(
          'absolute left-0 top-[3px] size-[18px] rounded-full border-2 shadow-[0_0_0_4px_#fff]',
          dot === 'paid' ? 'border-done bg-mint' : dot === 'credit' ? 'border-violet bg-violet' : 'border-violet bg-white',
        )}
      >
        <span className="lp-step-ring absolute -inset-[5px] rounded-full border-2 border-violet opacity-0" />
      </span>
      <p className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 font-display text-base font-semibold leading-[1.4] text-ink">{name}</p>
      {children}
    </li>
  );
}

function StepNote({ children }: { children: ReactNode }) {
  return <p className="mt-[3px] text-sm leading-normal text-slate">{children}</p>;
}

function ChapterTrace() {
  return (
    <Chapter
      n={5}
      kicker="The trace"
      tone="wash"
      title={<>One click, followed all the way to&nbsp;paid.</>}
      copy={
        <>
          <Lede>Every clickable placement gets a tracked link. Every tap can be followed to a sale, or to an honest “unknown”.</Lede>
          <Body>
            The link opens your own landing page, with a short visitor notice and no third-party pixels, trackers or replay scripts. Your
            pages keep every version, roll back in one step and can run 50/50 tests. Checkout runs on Stripe, or on the built-in test
            checkout until you connect it. The buyer gets the file by download link, and the sale is credited to the last eligible click
            within seven days.
          </Body>
          <Body wide>
            Bots and link previews don’t count as clicks. On Instagram and YouTube Shorts the only clickable link is the profile link, so it
            credits the campaign, never a single video. Orders with no known source still count: they stay in the total, marked unlinked.
          </Body>
        </>
      }
    >
      <Vignette caption="Illustration of one order’s history in the sample workspace.">
        <Panel sample>
          <PanelBar title="One paid order · how it got here">
            <SampleTag />
          </PanelBar>
          <ol>
            <Step name="Tap">
              <p className="mt-1 text-[0.8125rem] text-slate">
                <code className={CODE}>/go/mm-b01</code>
              </p>
              <StepNote>Click recorded. Link previews and bots set aside.</StepNote>
            </Step>
            <Step name="Your page">
              <p className="mt-1 text-[0.8125rem] text-slate">
                <code className={CODE}>/p/monday-map-sample</code> · version B
              </p>
              <div className="mt-2.5 rounded-xl border border-line bg-mist p-3 text-[0.8125rem] leading-normal text-ink">
                <p>This page counts visits anonymously so the seller can see which videos help. No ads, pixels or recordings. Checkout works either way.</p>
                <p className="mt-2.5 flex flex-wrap justify-end gap-2">
                  <FakeButton look="quiet" size="sm">
                    Necessary only
                  </FakeButton>
                  <FakeButton size="sm">OK</FakeButton>
                </p>
              </div>
            </Step>
            <Step name="Checkout">
              <StepNote>Stripe, or the built-in test checkout.</StepNote>
            </Step>
            <Step name={<>Paid <span className="font-sans text-base font-semibold tabular-nums text-done">{p.orderAmount}</span></>} dot="paid" />
            <Step name="Delivered">
              <StepNote>Monday Map.pdf, by download link.</StepNote>
            </Step>
            <Step name={`Credited to video ${p.worked.code}`} dot="credit" last>
              <StepNote>Last eligible click within seven days.</StepNote>
            </Step>
          </ol>
          <p className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-line pt-3.5 text-sm leading-normal text-slate">
            <span>
              In December, <b className="font-semibold tabular-nums text-ink">{p.unlinkedOrders}</b> paid orders had no known source.
            </span>
            <span className="inline-flex flex-wrap items-center gap-2">
              Both stay in the total, marked <Chip tone="neutral">Unlinked</Chip>
            </span>
          </p>
        </Panel>
      </Vignette>
    </Chapter>
  );
}

/** Chapters 01 to 05: from the file to one paid order. */
export function StoryChapters() {
  return (
    <>
      <ChapterProduct />
      <ChapterEvidence />
      <ChapterPresenter />
      <ChapterRelease />
      <ChapterTrace />
    </>
  );
}
