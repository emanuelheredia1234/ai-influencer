import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import type { ConsentState, LandingContent } from '@/db/types';
import { formatMoney } from '@/lib/money';
import { newSecretToken } from '@/lib/ids';
import { CONSENT_COOKIE, VISITOR_COOKIE, loadPublicLanding, type PublicLanding } from '@/server/traffic';
import { SampleBanner } from '@/ui';
import { CheckoutButton, LandingRuntime } from './runtime';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

/** One lookup per request, shared by the metadata and the page, so both see the same version. */
const load = cache(async (slug: string): Promise<PublicLanding | null> => {
  const jar = await cookies();
  const stored = jar.get(CONSENT_COOKIE)?.value;
  const consent: ConsentState = stored === 'granted' || stored === 'declined' ? stored : 'unset';
  const cookieVisitor = jar.get(VISITOR_COOKIE)?.value;
  // A first visit gets a fresh anonymous id; the beacon keeps it only while measurement is permitted.
  const visitorId = cookieVisitor && /^[a-z2-7]{32}$/.test(cookieVisitor) ? cookieVisitor : newSecretToken();
  return loadPublicLanding(slug, { visitorId, consent });
});

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const landing = await load(slug);
  if (!landing) return { title: 'Page not found' };
  return {
    title: { absolute: landing.version?.content.headline ?? landing.offerTitle ?? 'Offer' },
    description: landing.version?.content.subhead,
    // Tracked visits arrive with a click id; keep crawlers off those variants.
    robots: { index: false, follow: false },
  };
}

function Section({ name, landing, content }: { name: LandingContent['order'][number]; landing: PublicLanding; content: LandingContent }) {
  switch (name) {
    case 'headline':
      return (
        <header className="space-y-3">
          {landing.offerTitle ? <p className="eyebrow text-violet">{landing.offerTitle}</p> : null}
          <h1 className="text-3xl font-semibold leading-tight text-ink [overflow-wrap:anywhere] sm:text-4xl">{content.headline}</h1>
          {content.subhead ? <p className="text-lg leading-7 text-slate">{content.subhead}</p> : null}
        </header>
      );
    case 'sample':
      if (landing.sampleAssetIds.length === 0) return null;
      return (
        <figure className="space-y-2">
          <div className="grid gap-3">
            {landing.sampleAssetIds.map((id, index) => (
              <a key={id} href={`/p/${landing.page.slug}/sample/${id}`} data-track="sample_click" data-track-label={`sample-${index + 1}`} className="block overflow-hidden rounded-2xl border border-line bg-white">
                {/* eslint-disable-next-line @next/next/no-img-element -- first-party sample bytes, sized by the browser */}
                <img src={`/p/${landing.page.slug}/sample/${id}`} alt={content.sampleCaption ?? 'Sample page'} className="h-auto w-full" loading={index === 0 ? 'eager' : 'lazy'} />
              </a>
            ))}
          </div>
          {content.sampleCaption ? <figcaption className="text-sm text-slate">{content.sampleCaption}</figcaption> : null}
        </figure>
      );
    case 'contents':
      if (content.bullets.length === 0) return null;
      return (
        <ul className="space-y-2">
          {content.bullets.map((bullet, index) => (
            <li key={index} className="flex gap-3 text-base leading-6 text-ink">
              <span aria-hidden className="mt-2 h-2 w-2 flex-none rounded-full bg-violet" />
              <span className="min-w-0">{bullet.text}</span>
            </li>
          ))}
        </ul>
      );
    case 'cta':
      return (
        <section aria-label="Get it" className="space-y-3 rounded-2xl border border-line bg-wash p-5">
          {landing.price ? (
            <p className="num text-2xl font-semibold text-ink">{formatMoney(landing.price.minor, landing.price.currency)}</p>
          ) : landing.priceNote ? (
            <p className="text-base font-medium text-ink">{landing.priceNote}</p>
          ) : null}
          {landing.checkoutEnabled ? (
            <CheckoutButton versionId={landing.version!.id} label={content.ctaLabel} />
          ) : (
            <p className="text-sm text-slate">Checkout opens again once the seller has confirmed the price.</p>
          )}
          {content.deliveryNote ? <p className="text-sm text-slate">{content.deliveryNote}</p> : null}
        </section>
      );
    case 'faq':
      if (content.faq.length === 0) return null;
      return (
        <section aria-label="Questions" className="space-y-2">
          <h2 className="text-lg font-semibold text-ink">Questions</h2>
          {content.faq.map((item, index) => (
            <details key={index} className="rounded-xl border border-line bg-white px-4 py-3">
              <summary className="min-h-8 cursor-pointer font-medium text-ink">{item.q}</summary>
              <p className="mt-2 text-sm leading-6 text-slate">{item.a}</p>
            </details>
          ))}
        </section>
      );
    default:
      return null;
  }
}

/** The first-party landing page of an offer (REQUIREMENTS A2, E3, X2, F3). */
export default async function LandingPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const query = await searchParams;
  const landing = await load(slug);
  if (!landing) notFound();

  const rawClick = typeof query.c === 'string' ? query.c : null;
  const clickRef = rawClick && /^clk_[a-z2-7]{16}$/.test(rawClick) ? rawClick : null;
  const jar = await cookies();
  const stored = jar.get(CONSENT_COOKIE)?.value;
  const consent: ConsentState = stored === 'granted' || stored === 'declined' ? stored : 'unset';

  return (
    <div className="min-h-dvh bg-mist">
      {landing.workspace.isDemo ? <SampleBanner /> : null}
      {landing.state === 'updating' || !landing.version ? (
        <main className="mx-auto flex max-w-xl flex-col gap-3 px-4 py-16">
          <h1 className="text-2xl font-semibold text-ink">This offer is being updated</h1>
          <p className="text-base leading-6 text-slate">The seller is updating this page. Please check back soon.</p>
        </main>
      ) : (
        <LandingRuntime
          slug={landing.page.slug}
          versionId={landing.version.id}
          clickRef={clickRef}
          consentMode={landing.workspace.consentMode}
          initialConsent={consent}
          inExperiment={landing.experiment !== null}
        >
          <main className="mx-auto flex max-w-2xl flex-col gap-8 px-4 py-8 sm:py-12">
            {landing.version.content.order.map((name) => (
              <Section key={name} name={name} landing={landing} content={landing.version!.content} />
            ))}
            <footer className="border-t border-line pt-4 text-xs leading-5 text-slate">
              Sold by {landing.workspace.name}. This page sets one first-party cookie to keep checkout working and, unless you choose
              “Necessary only”, counts visits anonymously. No ads, pixels or recordings.
            </footer>
          </main>
        </LandingRuntime>
      )}
    </div>
  );
}
