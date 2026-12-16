/**
 * Facts from an HTML page: title, description, canonical address, located text blocks and
 * price candidates. Runs inside the parse worker (see ../html.ts): the HTML parser is
 * synchronous and its cost grows with the square of the nesting depth, so a hostile page must
 * not be parsed on the server's own thread.
 *
 * Page text is data. Nothing in it is executed or followed: scripts, styles, hidden elements,
 * navigation and footers are left out of the text, and JSON-LD is only read as JSON.
 */
import * as cheerio from 'cheerio';
import type { DetectedPrice, Locator } from '@/db/types';
import { ODD_SPACES } from '../chars';
import { amountToMinor, findPricesInText, parseAmount } from '../prices';

export interface HtmlBlock {
  locator: Locator;
  text: string;
}

export interface HtmlExtraction {
  title: string;
  description?: string;
  canonicalUrl?: string;
  lang?: string;
  /** Name, SKU and brand from schema.org Product data, when the page has it. */
  product?: { name?: string; sku?: string; brand?: string };
  /** Visible text, block by block, in document order. */
  blocks: HtmlBlock[];
  /** Price candidates, most reliable first. */
  prices: DetectedPrice[];
  warnings: string[];
}

export interface HtmlExtractOptions {
  /** Text kept in total. Default 60,000 characters. */
  maxTextChars?: number;
  /** Default 2,000. */
  maxBlocks?: number;
  /** Currency a bare "$" stands for. Default USD. */
  dollarCurrency?: string;
}

/** Minimal view of a parsed node (the parser's own node type is not part of its public API). */
interface DomNode {
  type: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: DomNode[];
  parent?: DomNode | null;
}

const SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed', 'head', 'select', 'option', 'button', 'form', 'input', 'textarea']);
/** Boilerplate regions kept out of the text. */
const CHROME = new Set(['nav', 'footer', 'aside', 'header']);
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'li', 'ul', 'ol', 'table', 'tr', 'td', 'th', 'hr', 'blockquote', 'pre', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'details', 'summary', 'body']);
/** Elements nested deeper than this are not walked (browsers stop building the tree at 512). */
const MAX_DEPTH = 600;

const clean = (value: unknown): string =>
  String(value ?? '')
    .replace(ODD_SPACES, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const isTag = (node: DomNode | null | undefined): node is DomNode & { name: string } => Boolean(node && (node.type === 'tag' || node.type === 'script' || node.type === 'style') && node.name);

/** Position of each element among its same-tag siblings, computed once per parent. */
const siblingIndex = new WeakMap<DomNode, Map<DomNode, { index: number; count: number }>>();

function positionAmongSiblings(node: DomNode & { name: string }): { index: number; count: number } {
  const parent = node.parent;
  if (!parent) return { index: 1, count: 1 };
  let positions = siblingIndex.get(parent);
  if (!positions) {
    positions = new Map();
    const byTag = new Map<string, DomNode[]>();
    for (const child of parent.children ?? []) {
      if (!isTag(child)) continue;
      const list = byTag.get(child.name) ?? [];
      list.push(child);
      byTag.set(child.name, list);
    }
    for (const list of byTag.values()) list.forEach((child, i) => positions!.set(child, { index: i + 1, count: list.length }));
    siblingIndex.set(parent, positions);
  }
  return positions.get(node) ?? { index: 1, count: 1 };
}

/** Short CSS path: an id wins; otherwise a `tag:nth-of-type()` chain of at most five levels. */
function cssPath(el: DomNode): string {
  const parts: string[] = [];
  let node: DomNode | null | undefined = el;
  while (isTag(node) && parts.length < 5) {
    const id = node.attribs?.id;
    if (id && /^[A-Za-z][\w-]*$/.test(id)) {
      parts.unshift(`#${id}`);
      break;
    }
    const tag = node.name;
    if (tag === 'html' || tag === 'body') {
      parts.unshift(tag);
      break;
    }
    const position = positionAmongSiblings(node);
    parts.unshift(position.count > 1 ? `${tag}:nth-of-type(${position.index})` : tag);
    node = node.parent;
  }
  return parts.join(' > ');
}

function isHidden(el: DomNode): boolean {
  const attribs = el.attribs ?? {};
  if ('hidden' in attribs || attribs['aria-hidden'] === 'true') return true;
  const style = (attribs.style ?? '').replace(/\s+/g, '').toLowerCase();
  return style.includes('display:none') || style.includes('visibility:hidden');
}

/** Text of a node and its descendants, leaving out skipped and hidden elements. */
function visibleText(node: DomNode, depth = 0): string {
  if (node.type === 'text') return node.data ?? '';
  if (depth > MAX_DEPTH || node.type !== 'tag' || !node.name || SKIP.has(node.name) || isHidden(node)) return '';
  return (node.children ?? []).map((child) => visibleText(child, depth + 1)).join('');
}

type JsonObject = Record<string, unknown>;

/** Flatten JSON-LD (arrays, @graph, nested offers) into a list of objects. */
function jsonLdNodes(value: unknown, out: JsonObject[] = [], depth = 0): JsonObject[] {
  if (depth > 8 || out.length > 500) return out;
  if (Array.isArray(value)) {
    for (const item of value) jsonLdNodes(item, out, depth + 1);
  } else if (value && typeof value === 'object') {
    const node = value as JsonObject;
    out.push(node);
    for (const key of ['@graph', 'mainEntity', 'itemListElement', 'hasVariant', 'offers', 'item']) {
      if (node[key]) jsonLdNodes(node[key], out, depth + 1);
    }
  }
  return out;
}

const typesOf = (node: JsonObject): string[] => ([] as unknown[]).concat(node['@type'] ?? []).map(String);

interface Candidate {
  amount: number | null;
  currency: string | null;
  locator: Locator;
  excerpt: string;
  confidence: DetectedPrice['confidence'];
}

const RANK: Record<DetectedPrice['confidence'], number> = { high: 0, medium: 1, low: 2 };

function absoluteHttpUrl(href: string | undefined, baseUrl: string): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href, baseUrl);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export function extractHtmlInThread(html: string, baseUrl: string, opts: HtmlExtractOptions = {}): HtmlExtraction {
  const maxTextChars = opts.maxTextChars ?? 60_000;
  const maxBlocks = opts.maxBlocks ?? 2000;
  const $ = cheerio.load(html, { scriptingEnabled: false });
  const meta = (selector: string): string => clean($(selector).first().attr('content'));
  const warnings: string[] = [];
  const at = (selector: string, section?: string): Locator => (section ? { url: baseUrl, selector, section } : { url: baseUrl, selector });

  const firstHeading = $('h1').get(0) as unknown as DomNode | undefined;
  const title =
    clean($('head > title').first().text()).slice(0, 300) ||
    meta('meta[property="og:title"]').slice(0, 300) ||
    meta('meta[name="twitter:title"]').slice(0, 300) ||
    clean(firstHeading ? visibleText(firstHeading) : '').slice(0, 300);
  const description = (meta('meta[name="description"]') || meta('meta[property="og:description"]')).slice(0, 1000) || undefined;
  const canonicalUrl = absoluteHttpUrl($('link[rel="canonical"]').attr('href'), baseUrl);
  const lang = clean($('html').attr('lang')).slice(0, 35) || undefined;

  const candidates: Candidate[] = [];
  const add = (c: Candidate) => {
    if (candidates.length < 300 && c.amount !== null && Number.isFinite(c.amount) && c.amount > 0 && c.amount < 1_000_000) candidates.push(c);
  };

  // 1. JSON-LD Product / Offer / AggregateOffer
  let product: HtmlExtraction['product'];
  $('script[type="application/ld+json"]')
    .slice(0, 20)
    .each((i, el) => {
      const selector = `script[type="application/ld+json"]:nth-of-type(${i + 1})`;
      let data: unknown;
      try {
        data = JSON.parse($(el).contents().text());
      } catch {
        warnings.push(`Structured data block ${i + 1} on the page is not valid JSON and was skipped.`);
        return;
      }
      for (const node of jsonLdNodes(data)) {
        const types = typesOf(node);
        if (types.includes('Product') && !product) {
          const brand = node.brand as JsonObject | string | undefined;
          product = {
            name: clean(node.name).slice(0, 200) || undefined,
            sku: clean(node.sku).slice(0, 100) || undefined,
            brand: clean(typeof brand === 'object' && brand ? brand.name : brand).slice(0, 200) || undefined,
          };
        }
        if (types.includes('Offer') || types.includes('AggregateOffer')) {
          const spec = ([] as unknown[]).concat(node.priceSpecification ?? [])[0] as JsonObject | undefined;
          const currency = clean(node.priceCurrency ?? spec?.priceCurrency).toUpperCase() || null;
          const type = types.includes('AggregateOffer') ? 'AggregateOffer' : 'Offer';
          for (const key of ['price', 'lowPrice', 'highPrice'] as const) {
            const value = node[key] ?? (key === 'price' ? spec?.price : undefined);
            if (value === undefined || value === null || value === '') continue;
            add({
              amount: typeof value === 'number' ? value : parseAmount(String(value)),
              currency,
              locator: at(selector, `JSON-LD ${type}`),
              excerpt: `${type} ${key}=${clean(value).slice(0, 40)}${currency ? ` ${currency}` : ''}`,
              confidence: key === 'price' ? 'high' : 'medium',
            });
          }
        }
      }
    });

  // 2. Open Graph / product meta tags
  for (const [amountSelector, currencySelector] of [
    ['meta[property="product:price:amount"]', 'meta[property="product:price:currency"]'],
    ['meta[property="og:price:amount"]', 'meta[property="og:price:currency"]'],
  ] as const) {
    const value = meta(amountSelector);
    if (!value) continue;
    const currency = meta(currencySelector).toUpperCase() || null;
    add({
      amount: parseAmount(value),
      currency,
      locator: at(amountSelector),
      excerpt: `${amountSelector.slice(15, -2)}=${value.slice(0, 40)}${currency ? ` ${currency}` : ''}`,
      confidence: 'high',
    });
  }

  // 3. schema.org microdata
  $('[itemprop="price"], [itemprop="lowPrice"], [itemprop="highPrice"]')
    .slice(0, 50)
    .each((_, el) => {
      const node = $(el);
      const raw = clean(node.attr('content') ?? node.attr('value') ?? visibleText(el as unknown as DomNode)).slice(0, 80);
      const scope = node.closest('[itemscope]');
      const currencyNode = scope.find('[itemprop="priceCurrency"]').first();
      const fromText = findPricesInText(raw, opts)[0];
      const currency = clean(currencyNode.attr('content') ?? currencyNode.text()).slice(0, 8).toUpperCase() || fromText?.currency || null;
      const property = clean(node.attr('itemprop')).slice(0, 20);
      add({
        amount: fromText?.amount ?? parseAmount(raw.replace(/[^\d.,]/g, '')),
        currency,
        locator: at(cssPath(el as unknown as DomNode), `microdata ${property}`),
        excerpt: `${property}=${raw.slice(0, 40)}${currency ? ` ${currency}` : ''}`,
        confidence: 'medium',
      });
    });

  // Visible text, block by block. A heading starts a section; its text labels what follows.
  const blocks: HtmlBlock[] = [];
  let used = 0;
  let full = false;
  let leftOut = false;
  let section: string | undefined;
  let buffer = '';
  let bufferOwner: DomNode | null = null;
  const push = (owner: DomNode, text: string) => {
    if (!text || full) return;
    const kept = text.slice(0, maxTextChars - used);
    used += kept.length;
    blocks.push({ locator: at(cssPath(owner), section), text: kept });
    if (kept.length < text.length) leftOut = true;
    if (kept.length < text.length || blocks.length >= maxBlocks || used >= maxTextChars) full = true;
  };
  const flush = () => {
    if (bufferOwner && !full) {
      push(
        bufferOwner,
        buffer
          .split('\n')
          .map(clean)
          .filter(Boolean)
          .join('\n'),
      );
    }
    buffer = '';
    bufferOwner = null;
  };
  const walk = (node: DomNode, owner: DomNode, depth: number) => {
    if (full) {
      // The limit is reached: note that something follows, and stop reading.
      if (node.type === 'tag' || (node.type === 'text' && node.data?.trim())) leftOut = true;
      return;
    }
    if (node.type === 'text') {
      const text = (node.data ?? '').replace(/\s+/g, ' ');
      if (text.trim()) bufferOwner ??= owner;
      buffer += text;
      return;
    }
    if (node.type !== 'tag' || !node.name || depth > MAX_DEPTH) return;
    const tag = node.name;
    if (SKIP.has(tag) || CHROME.has(tag) || isHidden(node)) return;
    if (/^h[1-6]$/.test(tag)) {
      flush();
      const heading = clean(visibleText(node));
      if (heading) {
        section = heading.slice(0, 200);
        push(node, heading);
      }
      return;
    }
    if (tag === 'img') {
      const alt = clean(node.attribs?.alt);
      if (alt) {
        bufferOwner ??= owner;
        buffer += ` [image: ${alt.slice(0, 200)}] `;
      }
      return;
    }
    if (tag === 'br') {
      buffer += '\n';
      return;
    }
    if (BLOCK.has(tag)) {
      flush();
      for (const child of node.children ?? []) walk(child, node, depth + 1);
      flush();
    } else {
      for (const child of node.children ?? []) walk(child, owner, depth + 1);
    }
  };
  const body = $('body').get(0) as unknown as DomNode | undefined;
  if (body) walk(body, body, 0);
  flush();
  if (leftOut) warnings.push('The page has more text than the import limit; the rest was left out.');

  // 4. Currency amounts in the visible text: the least reliable source, but one a person can find on the page.
  for (const block of blocks) {
    for (const price of findPricesInText(block.text, opts)) {
      const start = Math.max(0, price.index - 40);
      const end = Math.min(block.text.length, price.index + price.raw.length + 40);
      add({
        amount: price.amount,
        currency: price.currency,
        locator: block.locator,
        excerpt: `${start > 0 ? '…' : ''}${clean(block.text.slice(start, end))}${end < block.text.length ? '…' : ''}`,
        confidence: 'low',
      });
    }
  }

  // A candidate without a currency takes the page's currency only when the page names exactly one.
  const currencies = new Set(candidates.map((c) => c.currency).filter((c): c is string => Boolean(c)));
  const pageCurrency = currencies.size === 1 ? [...currencies][0]! : null;
  const prices: DetectedPrice[] = [];
  let dropped = 0;
  for (const c of candidates) {
    const currency = c.currency ?? pageCurrency;
    if (!currency || !/^[A-Z]{3}$/.test(currency) || c.amount === null) {
      dropped++;
      continue;
    }
    prices.push({ amountMinor: amountToMinor(c.amount, currency), currency, locator: c.locator, excerpt: c.excerpt, confidence: c.confidence });
  }
  prices.sort((a, b) => RANK[a.confidence] - RANK[b.confidence]);
  if (dropped) warnings.push(`${dropped} price ${dropped === 1 ? 'value' : 'values'} on the page had no currency and ${dropped === 1 ? 'was' : 'were'} left out.`);
  const distinct = [...new Set(prices.map((p) => `${p.amountMinor} ${p.currency}`))];
  if (distinct.length > 1) warnings.push(`The page shows ${distinct.length} different prices. A person needs to confirm which one applies.`);
  if (prices.length === 0) warnings.push('No price was found on the page.');

  return {
    title,
    ...(description ? { description } : {}),
    ...(canonicalUrl ? { canonicalUrl } : {}),
    ...(lang ? { lang } : {}),
    ...(product ? { product } : {}),
    blocks,
    prices: prices.slice(0, 60),
    warnings,
  };
}
