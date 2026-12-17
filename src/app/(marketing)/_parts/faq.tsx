import { Band, STICKY } from './chapter';
import { Icon, SectionHead } from './ui';

/** Each answer matches what the studio does today (FINAL-SPEC §9, claims table). */
export const FAQ = [
  {
    q: 'Is the presenter a real person?',
    a: 'No. Presenters like Nora and Eli are fictional AI hosts. With your own Higgsfield or xAI API key, a presenter can be a realistic AI person, made from a description and kept the same in every video, but never a real person’s likeness. Every video says “AI presenter” on screen from the first frame, and direct posts carry the platform’s AI-content flag. A presenter never claims a personal experience.',
  },
  {
    q: 'Do I need API keys to try it?',
    a: 'No. Built-in simulators stand in for Upload-Post, Stripe, the language model and email, so you can run the whole loop first. Connect your own accounts when you’re ready to post and take payments. A realistic AI presenter needs your own Higgsfield or xAI API key, paid and billed by those services, plus a language model key for its likeness check. Without them, videos show the drawn presenter over the page; a plainly simulated look lets you try the realistic one, in videos that are never published.',
  },
  {
    q: 'Which platforms does it post to?',
    a: 'TikTok and YouTube Shorts, through your own Upload-Post account, now or on a schedule, once a private access test passes on that account. Posting to TikTok needs a paid Upload-Post plan. Instagram has no private test mode, so the studio prepares the Reel, cover and caption for you to post in the app.',
  },
  {
    q: 'Will it publish or spend money without me?',
    a: 'No. You stay in control of the offer, public release and any new spending. A campaign preview publishes nothing, changes no price and starts no render, and paid work stops at the monthly cap you set.',
  },
  {
    q: 'How is a sale credited to a video?',
    a: 'Every clickable placement gets a tracked link. A sale is credited to the last eligible click within seven days, and bots and link previews don’t count. A shared profile link credits the campaign rather than one video, and an order with no known source stays in your totals, marked unlinked.',
  },
  {
    q: 'Do my landing pages track visitors?',
    a: 'Only anonymously, and only for you. By default visitors see a short notice and can choose “Necessary only”; you can also set your pages to ask before counting anything. There are no third-party pixels, trackers or replay scripts, and checkout works either way.',
  },
  {
    q: 'Can my videos promise results?',
    a: 'Only what your source supports. A file can show what it contains; it can’t establish that a buyer will get an outcome. Outcome claims without customer or study evidence are removed before a script is written.',
  },
  {
    q: 'I don’t have a product yet. Can I still use it?',
    a: 'Yes. The creation studio tests demand with a sample first. Sample opens, sign-ups and requests for the full product are counted separately and never as sales: interest first, paid orders after launch.',
  },
] as const;

export function Questions() {
  return (
    <Band id="faq" labelledBy="faq-title" tone="white">
      <div className="grid gap-7 min-[1000px]:grid-cols-[minmax(0,4fr)_minmax(0,8fr)] min-[1000px]:items-start min-[1000px]:gap-16">
        <SectionHead
          kicker="Questions"
          title="Straight answers."
          lede="Still deciding? Every answer here matches what the studio does today."
          id="faq-title"
          className={STICKY}
        />
        <div className="border-t border-line">
          {FAQ.map((item) => (
            <details key={item.q} className="group border-b border-line">
              <summary className="-mx-3 flex min-h-16 items-center justify-between gap-4 rounded-xl px-3 py-4 font-display text-[1.0625rem] font-semibold leading-[1.35] tracking-[-0.01em] text-ink">
                {item.q}
                <span
                  aria-hidden="true"
                  className="grid size-7 flex-none place-items-center rounded-full border border-(--lp-line-strong) text-violet transition-[rotate,background-color] duration-200 group-open:rotate-45 group-hover:bg-wash motion-reduce:transition-none"
                >
                  <Icon name="plus" className="size-3.5" />
                </span>
              </summary>
              <p className="max-w-[40em] pb-5 pr-11 text-[1.0625rem] leading-[1.65] text-slate max-[420px]:text-base">{item.a}</p>
            </details>
          ))}
        </div>
      </div>
    </Band>
  );
}
