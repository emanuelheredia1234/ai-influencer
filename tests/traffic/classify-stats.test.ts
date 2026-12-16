import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@/lib/crypto';
import { DAY } from '@/lib/time';
import {
  applyLastClickRule,
  assertOpaqueUtm,
  assignArm,
  classifyRequest,
  compareArms,
  deviceOf,
  looksPersonal,
  periodBounds,
  referrerHostOf,
  sampleSizePerArm,
  verdictOf,
  wilsonInterval,
  type CandidateClick,
} from '@/server/traffic';
import { DESKTOP_UA, IPHONE_UA, headers } from './helpers';

const classify = (h: Record<string, string>, extra: Partial<Parameters<typeof classifyRequest>[0]> = {}) =>
  classifyRequest({ method: 'GET', header: headers(h), ...extra }).classification;

describe('click classification', () => {
  it('a phone or desktop browser is a human', () => {
    expect(classify({ 'user-agent': IPHONE_UA })).toBe('human');
    expect(classify({ 'user-agent': DESKTOP_UA })).toBe('human');
  });

  it('HEAD requests and link-preview fetchers are previews', () => {
    expect(classifyRequest({ method: 'HEAD', header: headers({ 'user-agent': IPHONE_UA }) }).classification).toBe('preview');
    for (const ua of [
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'Mozilla/5.0 (Macintosh) AppleWebKit (KHTML, like Gecko) facebookexternalhit/1.1 Facebot Twitterbot/1.0',
      'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
      'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
      'TelegramBot (like TwitterBot)',
      'WhatsApp/2.23.20.0 A',
      'LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)',
    ]) {
      expect(classify({ 'user-agent': ua }), ua).toBe('preview');
    }
  });

  it('prefetch hints are prefetches', () => {
    expect(classify({ 'user-agent': DESKTOP_UA, purpose: 'prefetch' })).toBe('prefetch');
    expect(classify({ 'user-agent': DESKTOP_UA, 'sec-purpose': 'prefetch;prerender' })).toBe('prefetch');
  });

  it('crawlers, scripts, headless browsers and missing agents are bots', () => {
    expect(classify({})).toBe('bot');
    expect(classify({ 'user-agent': 'curl/8.4.0' })).toBe('bot');
    expect(classify({ 'user-agent': 'python-requests/2.31' })).toBe('bot');
    expect(classify({ 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' })).toBe('bot');
    expect(classify({ 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/120.0 Safari/537.36' })).toBe('bot');
    expect(classify({ 'user-agent': 'SomethingCustom' })).toBe('bot');
  });

  it('test links, the test flag and the owner’s own browser are tests', () => {
    expect(classify({ 'user-agent': IPHONE_UA }, { linkKind: 'test' })).toBe('test');
    expect(classify({ 'user-agent': IPHONE_UA }, { testFlag: true })).toBe('test');
    expect(classify({ 'user-agent': IPHONE_UA }, { fromStudioSession: true })).toBe('test');
  });

  it('keeps only the device family and the referrer host', () => {
    expect(deviceOf(IPHONE_UA)).toBe('mobile');
    expect(deviceOf(DESKTOP_UA)).toBe('desktop');
    expect(deviceOf('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)')).toBe('tablet');
    expect(deviceOf(null)).toBe('unknown');
    expect(referrerHostOf('https://www.tiktok.com/@someone/video/123?email=a@b.c')).toBe('www.tiktok.com');
    expect(referrerHostOf('android-app://com.instagram')).toBeNull();
  });
});

describe('UTM fields carry opaque codes only', () => {
  it('refuses personal data', () => {
    expect(looksPersonal('jane@example.com')).toBe(true);
    expect(looksPersonal('+1 (555) 123-4567')).toBe(true);
    expect(looksPersonal('Jane Doe')).toBe(true);
    expect(looksPersonal('c1-b03')).toBe(false);
    expect(() => assertOpaqueUtm({ source: 'tiktok', medium: 'social', campaign: 'jane@example.com' })).toThrow(/personal data/);
    expect(() => assertOpaqueUtm({ source: 'tiktok', medium: 'social', campaign: 'c1', content: '5551234567' })).toThrow(/personal data/);
    expect(assertOpaqueUtm({ source: 'tiktok', medium: 'social', campaign: 'c1', content: 'b03-p1' })).toEqual({
      source: 'tiktok',
      medium: 'social',
      campaign: 'c1',
      content: 'b03-p1',
    });
  });
});

describe('page test statistics', () => {
  it('Wilson interval matches the textbook value', () => {
    const [lo, hi] = wilsonInterval(10, 100);
    expect(lo).toBeCloseTo(0.0552, 3);
    expect(hi).toBeCloseTo(0.1744, 3);
    expect(wilsonInterval(0, 0)).toEqual([0, 1]);
  });

  it('the difference interval decides better, worse or inconclusive', () => {
    const clear = compareArms({ exposures: 2000, orders: 40 }, { exposures: 2000, orders: 120 });
    expect(clear.ci95[0]).toBeGreaterThan(0);
    expect(verdictOf(clear)).toBe('variant_better');
    expect(clear.pValue).toBeLessThan(0.001);

    const worse = compareArms({ exposures: 2000, orders: 120 }, { exposures: 2000, orders: 40 });
    expect(verdictOf(worse)).toBe('variant_worse');

    const pilot = compareArms({ exposures: 200, orders: 5 }, { exposures: 200, orders: 8 });
    expect(pilot.ci95[0]).toBeLessThan(0);
    expect(pilot.ci95[1]).toBeGreaterThan(0);
    expect(verdictOf(pilot)).toBe('inconclusive');
  });

  it('sample size per arm for a 4% baseline and a 2-point lift', () => {
    const n = sampleSizePerArm(0.04, 0.02);
    expect(n).toBeGreaterThan(1800);
    expect(n).toBeLessThan(2000);
    expect(() => sampleSizePerArm(0, 0.02)).toThrow();
    expect(() => sampleSizePerArm(0.04, 0)).toThrow();
  });

  it('assignment is stable per visitor and close to 50/50', () => {
    const arms = new Map<string, number>();
    for (let i = 0; i < 4000; i++) {
      const key = sha256Hex(`v${i}`);
      const first = assignArm('exp_x', key, 50, sha256Hex);
      expect(assignArm('exp_x', key, 50, sha256Hex)).toBe(first);
      arms.set(first, (arms.get(first) ?? 0) + 1);
    }
    expect(arms.get('variant')!).toBeGreaterThan(1850);
    expect(arms.get('variant')!).toBeLessThan(2150);
  });
});

describe('attribution rule last-click-7d.v1 (pure)', () => {
  const paidAt = new Date('2026-12-10T12:00:00Z');
  const at = (msBefore: number) => new Date(paidAt.getTime() - msBefore);
  const c = (id: string, msBefore: number, over: Partial<CandidateClick> = {}): CandidateClick => ({
    clickId: id,
    linkId: `lnk_${id}`,
    occurredAt: at(msBefore),
    classification: 'human',
    linkKind: 'placement',
    campaignId: 'cmp',
    creativeId: `crv_${id}`,
    presenterId: null,
    publicationId: null,
    ...over,
  });
  const rule = (list: CandidateClick[], includeTestClicks = false) => applyLastClickRule(list, { paidAt, windowDays: 7, includeTestClicks });

  it('two clicks: the last one wins, first touch is kept', () => {
    const d = rule([c('a', 3 * DAY), c('b', DAY)]);
    expect(d.status).toBe('linked');
    expect(d.credited?.clickId).toBe('b');
    expect(d.firstTouch?.clickId).toBe('a');
  });

  it('window edges: exactly 7 days counts, a millisecond more does not', () => {
    expect(rule([c('edge', 7 * DAY)]).credited?.clickId).toBe('edge');
    const out = rule([c('old', 7 * DAY + 1)]);
    expect(out.status).toBe('unlinked');
    expect(out.reasonCode).toBe('outside_window');
    expect(out.firstTouch?.clickId).toBe('old');
  });

  it('clicks after payment never count', () => {
    expect(rule([c('late', -1000)]).reasonCode).toBe('no_eligible_click');
  });

  it('bots, previews and prefetches never count; tests only for test orders', () => {
    const list = [c('bot', DAY, { classification: 'bot' }), c('prev', DAY, { classification: 'preview' }), c('pre', DAY, { classification: 'prefetch' })];
    expect(rule(list).reasonCode).toBe('no_eligible_click');
    const test = [c('t', DAY, { classification: 'test' })];
    expect(rule(test).status).toBe('unlinked');
    expect(rule(test, true).credited?.clickId).toBe('t');
  });

  it('a shared profile link earns profile credit', () => {
    const d = rule([c('a', 2 * DAY), c('p', DAY, { linkKind: 'profile_shared', creativeId: null })]);
    expect(d.reasonCode).toBe('profile_click');
    expect(d.credited?.clickId).toBe('p');
  });
});

describe('periods', () => {
  it('a month in the workspace time zone', () => {
    const { start, end } = periodBounds('2026-12', 'America/Denver');
    expect(start.toISOString()).toBe('2026-12-01T07:00:00.000Z');
    expect(end.toISOString()).toBe('2027-01-01T07:00:00.000Z');
    const summer = periodBounds('2026-07', 'America/Denver');
    expect(summer.start.toISOString()).toBe('2026-07-01T06:00:00.000Z');
  });
});
