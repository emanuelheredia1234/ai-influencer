/**
 * The public landing page (src/app/(marketing)), rendered to static markup as the server sends
 * it: one h1 and headings that never skip a level, landmarks, links that stay on this site,
 * labels that resolve, nothing focusable inside decoration, and the variants that follow the
 * deployment (ALLOW_SIGNUP, SEED_DEMO, and whether the samples' public pages exist yet). No
 * database is involved.
 */
import path from 'node:path';
import { load, type CheerioAPI } from 'cheerio';
import { describe, expect, it } from 'vitest';
import { Landing, type LandingProps } from '@/app/(marketing)/_parts/landing';
import { OG_FONT_TEXT } from '@/app/(marketing)/_parts/og-text';
import { SAMPLE_PAGES } from '@/app/(marketing)/_parts/try-it';
import { readFontCoverage } from '@/server/media/workers/glyphs';
import { html } from './render';

const VARIANTS: LandingProps[] = [
  { signupOpen: true, samples: true, samplePages: true },
  { signupOpen: true, samples: true, samplePages: false },
  { signupOpen: true, samples: false, samplePages: false },
  { signupOpen: false, samples: true, samplePages: true },
  { signupOpen: false, samples: false, samplePages: false },
];

const INVITATION = 'New accounts on this studio are by invitation.';
const SAMPLE_WORKSPACES = 'read-only sample workspaces';

function render(props: LandingProps): { $: CheerioAPI; markup: string } {
  const markup = html(<Landing {...props} />);
  return { $: load(markup), markup };
}

const text = ($: CheerioAPI, selector: string) => $(selector).text().replace(/\s+/g, ' ').trim();

describe.each(VARIANTS)('landing page (sign-up open: $signupOpen, samples: $samples, sample pages: $samplePages)', (props) => {
  const { $, markup } = render(props);

  it('has one h1, the headline, and headings that never skip a level', () => {
    expect($('h1')).toHaveLength(1);
    expect(text($, 'h1')).toBe('Product in. Campaign out. Every sale traced.');
    const levels = $('h1, h2, h3, h4, h5, h6')
      .toArray()
      .map((el) => Number(el.tagName.slice(1)));
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i++) expect(levels[i]! - levels[i - 1]!, `heading ${i}`).toBeLessThanOrEqual(1);
    // The six chapters, in order, each with its "Chapter N:" prefix for screen readers.
    for (let n = 1; n <= 6; n++) {
      expect($(`#chapter-${n}`).attr('aria-labelledby')).toBe(`ch${n}-title`);
      expect(text($, `#chapter-${n} .sr-only`)).toContain(`Chapter ${n}:`);
    }
  });

  it('has the landmarks: banner, page navigation, main, contentinfo', () => {
    expect($('.lp > header')).toHaveLength(1);
    expect($('main#main').attr('tabindex')).toBe('-1');
    expect($('nav[aria-label="On this page"]')).toHaveLength(1);
    expect($('nav#story').attr('aria-labelledby')).toBe('contents-title');
    expect($('.lp > footer nav[aria-label="Account"]')).toHaveLength(1);
    expect($('a').first().attr('href')).toBe('#main');
    expect($('a').first().text()).toBe('Skip to content');
  });

  it('links only to this site and fetches nothing from another host', () => {
    expect(markup).not.toMatch(/https?:\/\//i);
    expect(markup).not.toMatch(/<(script|img|iframe|link|video|audio|source|object|embed)\b/i);
    expect(markup).not.toMatch(/url\(/i);
    const ids = new Set($('[id]').toArray().map((el) => $(el).attr('id')));
    for (const el of $('a[href]').toArray()) {
      const href = $(el).attr('href')!;
      if (href.startsWith('#')) expect(ids.has(href.slice(1)), `anchor ${href}`).toBe(true);
      else expect(href, 'a same-origin path').toMatch(/^\/(?!\/)/);
    }
    for (const el of $('use').toArray()) {
      const ref = $(el).attr('href')!;
      expect(ids.has(ref.slice(1)), `sprite ${ref}`).toBe(true);
    }
  });

  it('has unique ids and labels that resolve', () => {
    const ids = $('[id]')
      .toArray()
      .map((el) => $(el).attr('id'));
    expect(new Set(ids).size).toBe(ids.length);
    for (const el of $('[aria-labelledby]').toArray()) {
      for (const id of $(el).attr('aria-labelledby')!.split(/\s+/)) expect(ids, `aria-labelledby ${id}`).toContain(id);
    }
    expect($('label:contains("Pause animations") input[type="checkbox"].lp-pause')).toHaveLength(1);
  });

  it('keeps decoration out of the keyboard and screen-reader path', () => {
    const focusable = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';
    expect($('[aria-hidden="true"]').find(focusable)).toHaveLength(0);
    // Look-alike buttons inside illustrations are hidden spans, never controls.
    expect($('button')).toHaveLength(0);
    for (const svg of $('svg').toArray()) {
      const hidden = $(svg).attr('aria-hidden') === 'true' || $(svg).closest('[aria-hidden="true"]').length > 0;
      expect(hidden, 'every svg is decorative').toBe(true);
    }
  });

  it('captions every illustration as one', () => {
    const figures = $('main figure').toArray();
    expect(figures.length).toBeGreaterThanOrEqual(10);
    for (const figure of figures) {
      const caption = $(figure).children('figcaption').text().trim();
      expect(caption, 'figure caption').toMatch(/^Illustration\b/);
    }
  });

  it('shows the AI disclosure on the presenter and says the presenters are fictional', () => {
    expect(markup).toContain('Ad for Monday Map • AI presenter');
    expect(markup).toContain('Fictional AI host');
    expect($('#top figure figcaption').text()).toContain('fictional AI host');
    expect(text($, 'footer')).toContain('Presenters are fictional AI hosts and are always labeled.');
  });

  it('says a realistic presenter needs the owner’s own key, keeps one face, is never a real person and is always labeled', () => {
    const words = text($, 'body');
    expect(words).toContain('With your own Higgsfield or xAI API key, a presenter can also be a realistic, fictional AI person with the same face in every video');
    expect(words).toContain('labeled as AI like every presenter');
    expect(words).toContain('Without a key, the studio draws the page demonstration as before.');
    expect(words).toContain('never a real person’s likeness');
    expect(words).toContain('A realistic AI presenter needs your own Higgsfield or xAI API key, paid and billed by those services');
    // The connections screen lists the presenter among the simulators.
    expect(text($, '#try')).toContain('Higgsfield or Grok (xAI)');
    expect(text($, '#try')).toContain('five simulators');
  });

  it('offers the right doors for the deployment', () => {
    const hrefsOf = (label: RegExp) =>
      $('a')
        .toArray()
        .filter((el) => label.test($(el).text().trim()))
        .map((el) => $(el).attr('href'));
    const create = hrefsOf(/^Create your studio$/);
    const signIn = hrefsOf(/^Sign in$/);
    expect(signIn.length).toBeGreaterThan(0);
    expect(new Set(signIn)).toEqual(new Set(['/login']));
    if (props.signupOpen) {
      // Header, hero, chapter 06, "Try it", the phone bar, final call and footer.
      expect(create).toHaveLength(7);
      expect(new Set(create)).toEqual(new Set(['/register']));
      expect($('#top a[href="/register"]').text()).toBe('Create your studio');
      expect($('#top a[href="/login"]').text()).toBe('Sign in');
      expect(markup).not.toContain(INVITATION);
      // The phone bar sits after the questions and before the last call to action.
      expect($('.lp-bar a[href="/register"]')).toHaveLength(1);
      expect($('#faq').nextAll('.lp-bar')).toHaveLength(1);
      expect(markup).toContain('No API keys needed to start.');
    } else {
      expect(create).toHaveLength(0);
      expect($('a[href="/register"]')).toHaveLength(0);
      expect($('.lp-bar')).toHaveLength(0);
      // Members get one quiet way in; nothing on the page invites a visitor who cannot sign up.
      expect($('#top a[href="/login"]').text()).toBe('Sign in to your studio');
      expect($('#top a[href="/login"]').attr('class')).not.toContain('bg-violet');
      expect(markup.split(INVITATION)).toHaveLength(3);
      for (const invitation of ['Your turn', 'Bring one product', 'No API keys needed', 'Try every step', 'Run your own product']) {
        expect(markup, invitation).not.toContain(invitation);
      }
    }
  });

  it('mentions the sample workspaces when the deployment seeds them, and links their pages once they exist', () => {
    const links = $('a[href^="/p/"]')
      .toArray()
      .map((el) => $(el).attr('href'));
    expect(links).toEqual(props.samples && props.samplePages ? SAMPLE_PAGES.map((p) => p.href) : []);
    if (props.samples) expect(markup).toContain(SAMPLE_WORKSPACES);
    else expect(markup).not.toContain(SAMPLE_WORKSPACES);
    // The page with a working test checkout comes first; the held page second.
    if (links.length) expect(links[0]).toBe('/p/monday-map-comparison-sample');
  });

  it('writes two-sentence headlines one sentence per line', () => {
    for (const id of ['ch2-title', 'ch3-title', 'ch4-title', 'ch6-title', 'control-title', 'final-title']) {
      const lines = $(`#${id} span.block`)
        .toArray()
        .map((el) => $(el).text());
      expect(lines.length, id).toBe(2);
      for (const line of lines) expect(line, id).toMatch(/[.?]$/);
    }
  });

  it('makes no claim the facts do not support', () => {
    const words = text($, 'body').toLowerCase();
    for (const banned of ['trusted by', 'testimonial', 'guarantee', 'per month', 'free trial', 'pricing', 'stars', 'customers love', 'facebook', 'linkedin', 'pinterest', 'snapchat']) {
      expect(words, banned).not.toContain(banned);
    }
    // Exactly the three platforms of PublishPlatform.
    expect(words).toContain('tiktok');
    expect(words).toContain('instagram');
    expect(words).toContain('youtube');
  });
});

describe('the sample page links', () => {
  it('use the slugs the demo seed creates', async () => {
    const { readFile } = await import('node:fs/promises');
    const root = path.resolve(import.meta.dirname, '../../src/server/demo');
    const seed = await readFile(path.join(root, 'seed.ts'), 'utf8');
    const comparison = await readFile(path.join(root, 'comparison.ts'), 'utf8');
    const slug = (href: string) => SAMPLE_PAGES.find((page) => page.href === href)!.href.slice(3);
    expect(seed).toContain(`createSamplePage(seed, mm, '${slug('/p/monday-map-sample')}'`);
    expect(comparison).toContain(`createSamplePage(seed, mm, '${slug('/p/monday-map-comparison-sample')}'`);
  });
});

describe('the social card', () => {
  it('only uses characters the bundled fonts draw, so the renderer never fetches a fallback font', () => {
    const fonts = path.resolve(import.meta.dirname, '../../assets/fonts');
    for (const [file, strings] of Object.entries(OG_FONT_TEXT)) {
      const covered = readFontCoverage(path.join(fonts, file));
      for (const value of strings) {
        const missing = [...value].filter((ch) => ch !== ' ' && !covered.has(ch.codePointAt(0)!));
        expect(missing, `${file}: ${value}`).toEqual([]);
      }
    }
  });
});
