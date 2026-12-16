// Built from src/server/media/workers by build.ts in that directory. Do not edit; rebuild instead.

// src/server/media/workers/parse-worker.ts
import { parentPort, workerData } from "node:worker_threads";

// src/server/media/workers/docx-core.ts
import * as cheerio from "cheerio";
import mammoth from "mammoth";
var ParseFailure = class extends Error {
  failure;
  constructor(code, message) {
    super(message);
    this.failure = { code, message };
  }
};
var BLOCKS = "h1,h2,h3,h4,h5,h6,p,li,td,th";
async function convertDocxInThread(bytes, maxChars) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let html;
  try {
    html = await mammoth.convertToHtml(
      { buffer },
      {
        // Image bytes are not needed for text; keep them out of memory and out of the HTML.
        convertImage: mammoth.images.imgElement(async () => ({ src: "" })),
        // Never follow links from the document to files on this machine.
        externalFileAccess: false
      }
    );
  } catch {
    throw new ParseFailure("unreadable", "This Word document could not be read. It may be damaged or incomplete.");
  }
  const $ = cheerio.load(html.value, { scriptingEnabled: false });
  const paragraphs = [];
  const warnings = [];
  let used = 0;
  let truncated = false;
  $(BLOCKS).each((_, el) => {
    if (truncated) return;
    const node = $(el);
    if (node.find(BLOCKS).length > 0) return;
    const text = node.text().replace(/\s+/g, " ").trim();
    if (!text) return;
    if (used + text.length > maxChars) {
      truncated = true;
      return;
    }
    used += text.length;
    const tag = el.tagName.toLowerCase();
    let style;
    if (/^h[1-6]$/.test(tag)) style = `heading${tag[1]}`;
    else if (tag === "li" || node.parents("li").length > 0) style = "list_item";
    else if (tag === "td" || tag === "th" || node.parents("td,th").length > 0) style = "table_cell";
    paragraphs.push(style ? { index: paragraphs.length, text, style } : { index: paragraphs.length, text });
  });
  if (truncated) warnings.push(`The document has more text than the limit of ${maxChars.toLocaleString("en-US")} characters; the rest was left out.`);
  if (paragraphs.length === 0) warnings.push("No text was found in this Word document.");
  const seen = /* @__PURE__ */ new Set();
  for (const message of html.messages) {
    const line = String(message.message).replace(/\s+/g, " ").trim().slice(0, 200);
    if (!line || seen.has(line) || seen.size >= 10) continue;
    seen.add(line);
    warnings.push(`Converter note: ${line}`);
  }
  return { paragraphs, text: paragraphs.map((p) => p.text).join("\n\n"), warnings };
}

// src/server/media/workers/html-core.ts
import * as cheerio2 from "cheerio";

// src/server/media/chars.ts
var escapeCodePoint = (code) => `\\u{${code.toString(16)}}`;
function charClass(ranges, flags = "gu") {
  const body = ranges.map((r) => typeof r === "number" ? escapeCodePoint(r) : `${escapeCodePoint(r[0])}-${escapeCodePoint(r[1])}`).join("");
  return new RegExp(`[${body}]`, flags.includes("u") ? flags : `${flags}u`);
}
var ODD_SPACES = /* @__PURE__ */ charClass([160, 8199, 8201, 8239, [8203, 8205], 65279]);

// src/lib/money.ts
var ZERO_DECIMAL = /* @__PURE__ */ new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
function minorUnitDigits(currency) {
  return ZERO_DECIMAL.has(currency.toUpperCase()) ? 0 : 2;
}

// src/server/media/prices.ts
var SYMBOLS = {
  US$: "USD",
  CA$: "CAD",
  A$: "AUD",
  "€": "EUR",
  "£": "GBP",
  "¥": "JPY",
  "₹": "INR"
};
var CODES = "USD|EUR|GBP|CAD|AUD|NZD|JPY|INR|MXN|BRL|CHF|SEK|NOK|DKK|PLN";
var NUM = "\\d{1,3}(?:[,.\\u202f]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?";
var PRICE_PATTERN = `(?:(US\\$|CA\\$|A\\$|[$€£¥₹])\\s?(${NUM}))|(?:\\b(${CODES})\\s?(${NUM}))|(?:(?<![\\d.,])(${NUM})\\s?(${CODES})\\b)`;
function parseAmount(raw) {
  let s = String(raw).replace(/\s/g, "");
  if (!/^\d[\d.,]*$/.test(s)) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma > lastDot) {
    s = /,\d{1,2}$/.test(s) ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  } else if (lastComma === -1 && /\.\d{3}$/.test(s) && s.indexOf(".") !== lastDot) {
    s = s.replace(/\./g, "");
  } else {
    s = s.replace(/,/g, "");
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
function findPricesInText(text, opts = {}) {
  const out = [];
  const pattern = new RegExp(PRICE_PATTERN, "g");
  for (const m of text.matchAll(pattern)) {
    const symbol = m[1];
    const currency = symbol ? symbol === "$" ? opts.dollarCurrency ?? "USD" : SYMBOLS[symbol] : m[3] ?? m[6];
    const amount = parseAmount(m[2] ?? m[4] ?? m[5] ?? "");
    if (!currency || amount === null || amount <= 0 || amount >= 1e6) continue;
    out.push({ amount, currency: currency.toUpperCase(), raw: m[0], index: m.index });
  }
  return out;
}
function amountToMinor(amount, currency) {
  return Math.round(amount * 10 ** minorUnitDigits(currency));
}

// src/server/media/workers/html-core.ts
var SKIP = /* @__PURE__ */ new Set(["script", "style", "noscript", "template", "svg", "canvas", "iframe", "object", "embed", "head", "select", "option", "button", "form", "input", "textarea"]);
var CHROME = /* @__PURE__ */ new Set(["nav", "footer", "aside", "header"]);
var BLOCK = /* @__PURE__ */ new Set(["p", "div", "section", "article", "main", "li", "ul", "ol", "table", "tr", "td", "th", "hr", "blockquote", "pre", "dl", "dt", "dd", "figure", "figcaption", "details", "summary", "body"]);
var MAX_DEPTH = 600;
var clean = (value) => String(value ?? "").replace(ODD_SPACES, " ").replace(/\s+/g, " ").trim();
var isTag = (node) => Boolean(node && (node.type === "tag" || node.type === "script" || node.type === "style") && node.name);
var siblingIndex = /* @__PURE__ */ new WeakMap();
function positionAmongSiblings(node) {
  const parent = node.parent;
  if (!parent) return { index: 1, count: 1 };
  let positions = siblingIndex.get(parent);
  if (!positions) {
    positions = /* @__PURE__ */ new Map();
    const byTag = /* @__PURE__ */ new Map();
    for (const child of parent.children ?? []) {
      if (!isTag(child)) continue;
      const list = byTag.get(child.name) ?? [];
      list.push(child);
      byTag.set(child.name, list);
    }
    for (const list of byTag.values()) list.forEach((child, i) => positions.set(child, { index: i + 1, count: list.length }));
    siblingIndex.set(parent, positions);
  }
  return positions.get(node) ?? { index: 1, count: 1 };
}
function cssPath(el) {
  const parts = [];
  let node = el;
  while (isTag(node) && parts.length < 5) {
    const id = node.attribs?.id;
    if (id && /^[A-Za-z][\w-]*$/.test(id)) {
      parts.unshift(`#${id}`);
      break;
    }
    const tag = node.name;
    if (tag === "html" || tag === "body") {
      parts.unshift(tag);
      break;
    }
    const position = positionAmongSiblings(node);
    parts.unshift(position.count > 1 ? `${tag}:nth-of-type(${position.index})` : tag);
    node = node.parent;
  }
  return parts.join(" > ");
}
function isHidden(el) {
  const attribs = el.attribs ?? {};
  if ("hidden" in attribs || attribs["aria-hidden"] === "true") return true;
  const style = (attribs.style ?? "").replace(/\s+/g, "").toLowerCase();
  return style.includes("display:none") || style.includes("visibility:hidden");
}
function visibleText(node, depth = 0) {
  if (node.type === "text") return node.data ?? "";
  if (depth > MAX_DEPTH || node.type !== "tag" || !node.name || SKIP.has(node.name) || isHidden(node)) return "";
  return (node.children ?? []).map((child) => visibleText(child, depth + 1)).join("");
}
function jsonLdNodes(value, out = [], depth = 0) {
  if (depth > 8 || out.length > 500) return out;
  if (Array.isArray(value)) {
    for (const item of value) jsonLdNodes(item, out, depth + 1);
  } else if (value && typeof value === "object") {
    const node = value;
    out.push(node);
    for (const key of ["@graph", "mainEntity", "itemListElement", "hasVariant", "offers", "item"]) {
      if (node[key]) jsonLdNodes(node[key], out, depth + 1);
    }
  }
  return out;
}
var typesOf = (node) => [].concat(node["@type"] ?? []).map(String);
var RANK = { high: 0, medium: 1, low: 2 };
function absoluteHttpUrl(href, baseUrl) {
  if (!href) return void 0;
  try {
    const url = new URL(href, baseUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : void 0;
  } catch {
    return void 0;
  }
}
function extractHtmlInThread(html, baseUrl, opts = {}) {
  const maxTextChars = opts.maxTextChars ?? 6e4;
  const maxBlocks = opts.maxBlocks ?? 2e3;
  const $ = cheerio2.load(html, { scriptingEnabled: false });
  const meta = (selector) => clean($(selector).first().attr("content"));
  const warnings = [];
  const at = (selector, section2) => section2 ? { url: baseUrl, selector, section: section2 } : { url: baseUrl, selector };
  const firstHeading = $("h1").get(0);
  const title = clean($("head > title").first().text()).slice(0, 300) || meta('meta[property="og:title"]').slice(0, 300) || meta('meta[name="twitter:title"]').slice(0, 300) || clean(firstHeading ? visibleText(firstHeading) : "").slice(0, 300);
  const description = (meta('meta[name="description"]') || meta('meta[property="og:description"]')).slice(0, 1e3) || void 0;
  const canonicalUrl = absoluteHttpUrl($('link[rel="canonical"]').attr("href"), baseUrl);
  const lang = clean($("html").attr("lang")).slice(0, 35) || void 0;
  const candidates = [];
  const add = (c) => {
    if (candidates.length < 300 && c.amount !== null && Number.isFinite(c.amount) && c.amount > 0 && c.amount < 1e6) candidates.push(c);
  };
  let product;
  $('script[type="application/ld+json"]').slice(0, 20).each((i, el) => {
    const selector = `script[type="application/ld+json"]:nth-of-type(${i + 1})`;
    let data;
    try {
      data = JSON.parse($(el).contents().text());
    } catch {
      warnings.push(`Structured data block ${i + 1} on the page is not valid JSON and was skipped.`);
      return;
    }
    for (const node of jsonLdNodes(data)) {
      const types = typesOf(node);
      if (types.includes("Product") && !product) {
        const brand = node.brand;
        product = {
          name: clean(node.name).slice(0, 200) || void 0,
          sku: clean(node.sku).slice(0, 100) || void 0,
          brand: clean(typeof brand === "object" && brand ? brand.name : brand).slice(0, 200) || void 0
        };
      }
      if (types.includes("Offer") || types.includes("AggregateOffer")) {
        const spec = [].concat(node.priceSpecification ?? [])[0];
        const currency = clean(node.priceCurrency ?? spec?.priceCurrency).toUpperCase() || null;
        const type = types.includes("AggregateOffer") ? "AggregateOffer" : "Offer";
        for (const key of ["price", "lowPrice", "highPrice"]) {
          const value = node[key] ?? (key === "price" ? spec?.price : void 0);
          if (value === void 0 || value === null || value === "") continue;
          add({
            amount: typeof value === "number" ? value : parseAmount(String(value)),
            currency,
            locator: at(selector, `JSON-LD ${type}`),
            excerpt: `${type} ${key}=${clean(value).slice(0, 40)}${currency ? ` ${currency}` : ""}`,
            confidence: key === "price" ? "high" : "medium"
          });
        }
      }
    }
  });
  for (const [amountSelector, currencySelector] of [
    ['meta[property="product:price:amount"]', 'meta[property="product:price:currency"]'],
    ['meta[property="og:price:amount"]', 'meta[property="og:price:currency"]']
  ]) {
    const value = meta(amountSelector);
    if (!value) continue;
    const currency = meta(currencySelector).toUpperCase() || null;
    add({
      amount: parseAmount(value),
      currency,
      locator: at(amountSelector),
      excerpt: `${amountSelector.slice(15, -2)}=${value.slice(0, 40)}${currency ? ` ${currency}` : ""}`,
      confidence: "high"
    });
  }
  $('[itemprop="price"], [itemprop="lowPrice"], [itemprop="highPrice"]').slice(0, 50).each((_, el) => {
    const node = $(el);
    const raw = clean(node.attr("content") ?? node.attr("value") ?? visibleText(el)).slice(0, 80);
    const scope = node.closest("[itemscope]");
    const currencyNode = scope.find('[itemprop="priceCurrency"]').first();
    const fromText = findPricesInText(raw, opts)[0];
    const currency = clean(currencyNode.attr("content") ?? currencyNode.text()).slice(0, 8).toUpperCase() || fromText?.currency || null;
    const property = clean(node.attr("itemprop")).slice(0, 20);
    add({
      amount: fromText?.amount ?? parseAmount(raw.replace(/[^\d.,]/g, "")),
      currency,
      locator: at(cssPath(el), `microdata ${property}`),
      excerpt: `${property}=${raw.slice(0, 40)}${currency ? ` ${currency}` : ""}`,
      confidence: "medium"
    });
  });
  const blocks = [];
  let used = 0;
  let full = false;
  let leftOut = false;
  let section;
  let buffer = "";
  let bufferOwner = null;
  const push = (owner, text) => {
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
        buffer.split("\n").map(clean).filter(Boolean).join("\n")
      );
    }
    buffer = "";
    bufferOwner = null;
  };
  const walk = (node, owner, depth) => {
    if (full) {
      if (node.type === "tag" || node.type === "text" && node.data?.trim()) leftOut = true;
      return;
    }
    if (node.type === "text") {
      const text = (node.data ?? "").replace(/\s+/g, " ");
      if (text.trim()) bufferOwner ??= owner;
      buffer += text;
      return;
    }
    if (node.type !== "tag" || !node.name || depth > MAX_DEPTH) return;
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
    if (tag === "img") {
      const alt = clean(node.attribs?.alt);
      if (alt) {
        bufferOwner ??= owner;
        buffer += ` [image: ${alt.slice(0, 200)}] `;
      }
      return;
    }
    if (tag === "br") {
      buffer += "\n";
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
  const body = $("body").get(0);
  if (body) walk(body, body, 0);
  flush();
  if (leftOut) warnings.push("The page has more text than the import limit; the rest was left out.");
  for (const block of blocks) {
    for (const price of findPricesInText(block.text, opts)) {
      const start = Math.max(0, price.index - 40);
      const end = Math.min(block.text.length, price.index + price.raw.length + 40);
      add({
        amount: price.amount,
        currency: price.currency,
        locator: block.locator,
        excerpt: `${start > 0 ? "…" : ""}${clean(block.text.slice(start, end))}${end < block.text.length ? "…" : ""}`,
        confidence: "low"
      });
    }
  }
  const currencies = new Set(candidates.map((c) => c.currency).filter((c) => Boolean(c)));
  const pageCurrency = currencies.size === 1 ? [...currencies][0] : null;
  const prices = [];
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
  if (dropped) warnings.push(`${dropped} price ${dropped === 1 ? "value" : "values"} on the page had no currency and ${dropped === 1 ? "was" : "were"} left out.`);
  const distinct = [...new Set(prices.map((p) => `${p.amountMinor} ${p.currency}`))];
  if (distinct.length > 1) warnings.push(`The page shows ${distinct.length} different prices. A person needs to confirm which one applies.`);
  if (prices.length === 0) warnings.push("No price was found on the page.");
  return {
    title,
    ...description ? { description } : {},
    ...canonicalUrl ? { canonicalUrl } : {},
    ...lang ? { lang } : {},
    ...product ? { product } : {},
    blocks,
    prices: prices.slice(0, 60),
    warnings
  };
}

// src/server/media/workers/parse-worker.ts
async function main() {
  const data = workerData;
  let reply;
  try {
    if (data.op === "html") {
      reply = { ok: true, op: "html", result: extractHtmlInThread(data.html, data.baseUrl, data.options) };
    } else {
      reply = { ok: true, op: "docx", result: await convertDocxInThread(data.bytes, data.maxChars) };
    }
  } catch (error) {
    reply = {
      ok: false,
      error: error instanceof ParseFailure ? error.failure : {
        code: "unreadable",
        message: data.op === "html" ? "This page could not be read." : "This Word document could not be read. It may be damaged or incomplete."
      }
    };
  }
  parentPort?.postMessage(reply);
}
void main();
