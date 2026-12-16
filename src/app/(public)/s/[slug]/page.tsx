import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import { getSampleBySlug, type PublicSample } from '@/server/creation';
import { ActionForm, Checkbox, Chip, SampleBanner, SubmitButton, TextField } from '@/ui';
import { signUpAction } from './actions';
import { OpenBeacon } from './open-beacon';
import { SignupResult } from './signup-result';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

const load = cache(async (slug: string): Promise<PublicSample | null> => getSampleBySlug(slug));

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const sample = await load(slug);
  return {
    title: { absolute: sample ? `${sample.content.title} (private sample)` : 'Page not found' },
    // A private sample: never indexed, never followed, never shown in search results.
    robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false } },
    referrer: 'no-referrer',
  };
}

/** The private sample page with a voluntary sign-up (REQUIREMENTS N3, N4). */
export default async function PrivateSamplePage({ params, searchParams }: Props) {
  const { slug } = await params;
  const query = await searchParams;
  const sample = await load(slug);
  if (!sample) notFound();

  // Opens are counted by the browser, once a day (see OpenBeacon). The owner's preview links
  // carry ?preview=1 and are not counted; a signed-in member of the workspace is not counted either.
  const countOpen = query.preview !== '1';

  const { content } = sample;
  return (
    <div className="flex min-h-dvh flex-col bg-mist">
      {countOpen ? <OpenBeacon slug={sample.slug} /> : null}
      {sample.isDemo ? <SampleBanner /> : null}
      <header className="border-b border-line bg-white">
        <div className="mx-auto flex max-w-2xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <p className="min-w-0 truncate font-display text-base font-semibold text-ink">{sample.sellerName}</p>
          <Chip tone="neutral">Private sample</Chip>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-6 px-4 py-6 sm:px-6 sm:py-10">
        <section className="space-y-2">
          <p className="eyebrow text-violet [overflow-wrap:anywhere]">{sample.productName}</p>
          <h1 className="text-2xl font-semibold leading-tight text-ink [overflow-wrap:anywhere] sm:text-3xl">{content.title}</h1>
          {content.intro ? <p className="text-base leading-6 text-slate">{content.intro}</p> : null}
          <p>
            <a
              href={`/s/${sample.slug}/sample.pdf`}
              className="inline-flex min-h-11 items-center rounded-xl bg-violet px-4 py-2 text-sm font-semibold text-white hover:bg-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet"
              rel="nofollow noreferrer"
            >
              Download the printable PDF
            </a>
          </p>
        </section>

        <section aria-labelledby="how" className="space-y-3 rounded-2xl border border-line bg-white p-4 sm:p-5">
          <h2 id="how" className="text-lg font-semibold text-ink">
            How to use it
          </h2>
          <ol className="list-decimal space-y-2 pl-5 text-[0.9375rem] leading-6 text-ink">
            {content.instructions.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ol>
        </section>

        <section aria-labelledby="numbers" className="space-y-3 rounded-2xl border border-line bg-white p-4 sm:p-5">
          <h2 id="numbers" className="text-lg font-semibold text-ink">
            Your numbers
          </h2>
          <ul className="divide-y divide-line">
            {content.fields.map((field, i) => (
              <li key={i} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3">
                <span className="min-w-0 text-[0.9375rem] font-medium text-ink">{field.label}</span>
                <span className="num text-sm text-slate">____ {field.unit}</span>
                {field.hint ? <span className="w-full text-sm text-slate">{field.hint}</span> : null}
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="example" className="space-y-3 rounded-2xl border border-line bg-wash p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="example" className="text-lg font-semibold text-ink">
              Worked example
            </h2>
            <Chip tone="done">Arithmetic checked</Chip>
          </div>
          <p className="text-sm leading-6 text-slate">{content.example.description}</p>
          <ol className="space-y-2">
            {content.example.steps.map((step, i) => (
              <li key={i} className="rounded-xl bg-white px-3 py-2">
                <p className="text-sm font-medium text-ink">{step.label}</p>
                <p className="num flex flex-wrap justify-between gap-x-3 text-sm text-slate">
                  <span className="[overflow-wrap:anywhere]">{step.expression}</span>
                  <span className="font-semibold text-ink">
                    = {step.result} {step.unit}
                  </span>
                </p>
              </li>
            ))}
          </ol>
        </section>

        <section aria-labelledby="signup" className="space-y-3 rounded-2xl border border-line bg-white p-4 sm:p-5">
          <h2 id="signup" className="text-lg font-semibold text-ink">
            {sample.released ? 'The full product is ready' : 'Want the full product?'}
          </h2>
          <p className="text-sm leading-6 text-slate">
            Signing up is voluntary. Leave your email if you would like to hear when the full version is ready. Nothing is sold on this page.
          </p>
          <ActionForm action={signUpAction.bind(null, sample.slug)} resetOnSuccess aria-label="Sign up for the full product">
            <TextField name="email" type="email" label="Email" autoComplete="email" autoCapitalize="none" spellCheck={false} required />
            <Checkbox name="consent" label={sample.consentText} required />
            <Checkbox name="wantsFullProduct" label="I would use the full product" optional />
            <SignupResult />
            <div>
              <SubmitButton pendingLabel="Signing up…">Sign up</SubmitButton>
            </div>
          </ActionForm>
        </section>
      </main>

      <footer className="mx-auto w-full max-w-2xl px-4 pb-8 text-sm leading-5 text-slate sm:px-6">
        A private sample from {sample.sellerName}, shared with a small group. It is not listed anywhere and search engines are asked not to index it. Opening this page
        is counted once a day without cookies or any personal data.
      </footer>
    </div>
  );
}
