/**
 * Pure request classification for the tracked redirect (REQUIREMENTS A4, A7). No database, no
 * clock: the same input always gives the same answer, so the rules are unit-tested directly.
 *
 * Order of the rules matters: a link-preview fetcher also looks like a bot, and it is reported
 * as a preview because that is what the owner needs to know ("the clicks were the chat app
 * unfurling the link").
 */

export type ClickClass = 'human' | 'bot' | 'preview' | 'prefetch' | 'test';
export type Device = 'mobile' | 'tablet' | 'desktop' | 'unknown';

export interface ClassifyInput {
  /** HTTP method of the request. HEAD is never a person following a link. */
  method: string;
  /** Header lookup, case-insensitive (a `Headers` object or a plain map). */
  header: (name: string) => string | null | undefined;
  /** The link is a test link: every click on it is a test click. */
  linkKind?: 'placement' | 'profile_shared' | 'test';
  /** The request carries the studio's sign-in cookie: the owner is checking their own link. */
  fromStudioSession?: boolean;
  /** `?test=1` on the redirect: an explicit test click. */
  testFlag?: boolean;
}

export interface Classification {
  classification: ClickClass;
  device: Device;
  /** Short machine reason, kept for diagnostics (never personal data). */
  reason: string;
}

/** Link-preview fetchers of chat apps and social networks (they unfurl a pasted link). */
const PREVIEW_AGENTS: RegExp[] = [
  /facebookexternalhit/i,
  /facebot/i,
  /meta-externalagent/i,
  /twitterbot/i,
  /slackbot-linkexpanding/i,
  /slack-imgproxy/i,
  /slackbot/i,
  /discordbot/i,
  /telegrambot/i,
  /whatsapp/i,
  /linkedinbot/i,
  /skypeuripreview/i,
  /pinterestbot/i,
  /redditbot/i,
  /embedly/i,
  /iframely/i,
  /vkshare/i,
  /google-pagerenderer/i,
  /googleother/i,
  /mastodon/i,
  /bitlybot/i,
  /outbrain/i,
  /cardyb/i,
  /microsoftpreview/i,
];

/**
 * Generic crawler names ("Googlebot/2.1", "SomeBot", "examplebot/1.0"). They run on the user
 * agent with known device and brand names masked first: ordinary phones such as the Cubot range
 * ("CUBOT X30", "CUBOT_P40") carry "bot" at the end of a word.
 */
const GENERIC_BOT_AGENTS: RegExp[] = [/bot\b/i, /bot\//i];
const DEVICE_NAMES_WITH_BOT = /cubot/gi;

/** Crawlers, monitors, scripts and headless browsers. */
const BOT_AGENTS: RegExp[] = [
  /crawler/i,
  /spider/i,
  /crawl/i,
  /slurp/i,
  /bingpreview/i,
  /headlesschrome/i,
  /phantomjs/i,
  /puppeteer/i,
  /playwright/i,
  /selenium/i,
  /lighthouse/i,
  /pagespeed/i,
  /curl\//i,
  /wget\//i,
  /python-requests/i,
  /python-urllib/i,
  /aiohttp/i,
  /httpx/i,
  /go-http-client/i,
  /okhttp/i,
  /java\//i,
  /libwww-perl/i,
  /node-fetch/i,
  /undici/i,
  /axios\//i,
  /postmanruntime/i,
  /insomnia/i,
  /uptime/i,
  /pingdom/i,
  /statuscake/i,
  /monitor/i,
  /scanner/i,
  /scrapy/i,
  /ahrefs/i,
  /semrush/i,
  /mj12/i,
  /dotbot/i,
  /petalbot/i,
  /bytespider/i,
  /gptbot/i,
  /claudebot/i,
  /ccbot/i,
  /perplexity/i,
  /applebot/i,
  /yandex/i,
  /baiduspider/i,
  /duckduckbot/i,
  /archive\.org/i,
];

const BROWSER_HINT = /mozilla\/|opera\//i;

/** Device family from the user agent (only the family is kept, never the full string). */
export function deviceOf(userAgent: string | null | undefined): Device {
  const ua = userAgent ?? '';
  if (!ua) return 'unknown';
  if (/ipad|tablet|kindle|silk|playbook|(android(?!.*mobile))/i.test(ua)) return 'tablet';
  if (/mobi|iphone|ipod|android|blackberry|iemobile|opera mini|windows phone/i.test(ua)) return 'mobile';
  if (/windows|macintosh|mac os x|x11|linux|cros/i.test(ua)) return 'desktop';
  return 'unknown';
}

function isPrefetch(header: ClassifyInput['header']): boolean {
  const purpose = `${header('purpose') ?? ''} ${header('sec-purpose') ?? ''} ${header('x-purpose') ?? ''} ${header('x-moz') ?? ''}`.toLowerCase();
  if (purpose.includes('prefetch') || purpose.includes('preview') || purpose.includes('prerender')) return true;
  // Chrome's speculative loads announce themselves this way.
  if ((header('sec-fetch-dest') ?? '').toLowerCase() === 'empty' && (header('sec-fetch-mode') ?? '').toLowerCase() === 'no-cors') {
    return true;
  }
  return false;
}

/**
 * Classify one request to /go/<slug>.
 *
 * 1. Test links, an explicit test flag, or the owner's own signed-in browser → `test`.
 * 2. HEAD requests and known link-preview fetchers → `preview`.
 * 3. Browser prefetch / prerender hints → `prefetch`.
 * 4. No user agent, a known crawler, a script or a headless browser → `bot`.
 * 5. Everything else → `human`.
 */
export function classifyRequest(input: ClassifyInput): Classification {
  const ua = (input.header('user-agent') ?? '').trim();
  const device = deviceOf(ua);
  const method = input.method.toUpperCase();

  if (input.linkKind === 'test') return { classification: 'test', device, reason: 'test_link' };
  if (input.testFlag) return { classification: 'test', device, reason: 'test_flag' };
  if (input.fromStudioSession) return { classification: 'test', device, reason: 'studio_session' };

  if (method === 'HEAD') return { classification: 'preview', device, reason: 'head_request' };
  if (PREVIEW_AGENTS.some((re) => re.test(ua))) return { classification: 'preview', device, reason: 'preview_agent' };
  if (isPrefetch(input.header)) return { classification: 'prefetch', device, reason: 'prefetch_header' };

  if (!ua) return { classification: 'bot', device: 'unknown', reason: 'no_user_agent' };
  const masked = ua.replace(DEVICE_NAMES_WITH_BOT, '');
  if (GENERIC_BOT_AGENTS.some((re) => re.test(masked)) || BOT_AGENTS.some((re) => re.test(ua))) {
    return { classification: 'bot', device, reason: 'bot_agent' };
  }
  if (!BROWSER_HINT.test(ua)) return { classification: 'bot', device, reason: 'not_a_browser' };
  if (method !== 'GET') return { classification: 'bot', device, reason: 'unexpected_method' };

  return { classification: 'human', device, reason: 'browser' };
}

/** Host of the Referer header, without path or query (those can carry personal data). */
export function referrerHostOf(referer: string | null | undefined): string | null {
  if (!referer) return null;
  try {
    const url = new URL(referer);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.hostname.toLowerCase().slice(0, 253) || null;
  } catch {
    return null;
  }
}
