/**
 * GET for owner-supplied URLs (product and checkout page import), hardened against requests
 * to internal services (ARCHITECTURE §11, REQUIREMENTS R5).
 *
 * Rules:
 *  1. http and https only; no credentials in the URL; ports 80 and 443 only.
 *  2. Internal host names are refused (localhost, *.local, *.internal, cloud metadata names).
 *  3. An IP-literal host must be a public address. This is checked on the URL itself, because
 *     Node does not call the DNS lookup for IP literals.
 *  4. For names, every address in the DNS answer must be public. The check runs inside the
 *     socket's own lookup, so the address that was checked is the address that is connected
 *     to: there is no window for a second, different DNS answer. A mixed answer (one public
 *     and one private record) is refused.
 *  5. After connecting, the peer address is checked once more.
 *  6. Redirects are followed by hand, and every hop goes through rules 1 to 5 again.
 *  7. One deadline covers the whole fetch; the size cap counts decompressed bytes; only HTML
 *     content types are accepted.
 *
 * Not covered: when the server sits behind an outbound HTTP proxy, the proxy resolves names
 * and this code cannot pin addresses. This function always connects directly (`agent: false`).
 */
import dns from 'node:dns';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';
import ipaddr from 'ipaddr.js';
import { FetchBlockedError } from './errors';

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.intranet', '.lan', '.home', '.corp', '.home.arpa', '.svc', '.cluster.local'];
const BLOCKED_HOSTS = new Set(['localhost', 'metadata', 'metadata.google.internal', 'instance-data', 'kubernetes.default']);
const ALLOWED_PORTS = [80, 443];
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

export const DEFAULT_FETCH_LIMITS = {
  /** Total, across all redirects. */
  timeoutMs: 10_000,
  /** Of the decompressed body. */
  maxBytes: 2 * 1024 * 1024,
  maxRedirects: 4,
  contentTypes: ['text/html', 'application/xhtml+xml'] as readonly string[],
  userAgent: 'AIInfluencerStudioBot/1.0 (product page import)',
} as const;

/** Hooks for the test suite. Refused outside a test run; never wire these to user input. */
export interface SafeFetchTestHooks {
  /** Exact `host:port` values that skip the host, port and address rules (the local test server). */
  allowUnsafeHostPorts?: readonly string[];
  /** Replaces DNS, to simulate a public name that resolves to an internal address. */
  resolver?: LookupFunction;
  /** Lifts the port rule only, so the address rule is what a test exercises. */
  anyPort?: boolean;
}

export interface SafeFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /**
   * The workspace's approved import hosts. Empty or absent = any public host. An entry matches
   * its exact host name; `*.example.com` matches any subdomain of example.com. Every redirect
   * hop must match too. The address rules apply either way.
   */
  allowHosts?: readonly string[];
  contentTypes?: readonly string[];
  testOnly?: SafeFetchTestHooks;
}

export interface SafeFetchResult {
  /** Address of the page that answered, after redirects. */
  finalUrl: string;
  status: number;
  contentType: string;
  charset: string;
  /** Decompressed size. */
  bytes: number;
  body: Buffer;
  text: string;
  /** URLs that answered with a redirect, in order. */
  redirects: string[];
  remoteAddress: string | null;
}

/** True only for globally routable unicast addresses. */
export function isPublicAddress(address: string): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(address);
  } catch {
    return false;
  }
  if (parsed.kind() === 'ipv6') {
    const v6 = parsed as ipaddr.IPv6;
    // ::ffff:127.0.0.1 is 127.0.0.1.
    if (v6.isIPv4MappedAddress()) return isPublicAddress(v6.toIPv4Address().toString());
    // Only global unicast (2000::/3) can be public. That alone refuses the deprecated
    // IPv4-compatible range ::/96 (::127.0.0.1, ::a9fe:a9fe), which ipaddr.js labels 'unicast'.
    const first = v6.parts[0] ?? 0;
    if ((first & 0xe000) !== 0x2000) return false;
    // Within it, everything that is not plain unicast is refused: documentation, and the
    // ranges that embed an IPv4 address (NAT64, 6to4, Teredo).
    return v6.range() === 'unicast';
  }
  // IPv4 'unicast' excludes 0/8, loopback, private, link-local (169.254/16, cloud metadata),
  // carrier-grade NAT (100.64/10), multicast, broadcast and reserved ranges.
  return parsed.range() === 'unicast';
}

function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.$/, '');
}

function portOf(url: URL): number {
  return url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
}

/**
 * Rules 1 to 3 for one URL. Returns the parsed URL or throws a FetchBlockedError.
 * `base` resolves a relative redirect target.
 */
export function validateUrl(raw: string, opts: { base?: URL; anyPort?: boolean } = {}): URL {
  let url: URL;
  try {
    url = opts.base ? new URL(raw, opts.base) : new URL(raw);
  } catch {
    throw new FetchBlockedError('bad_url', 'That is not a valid web address.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchBlockedError('bad_scheme', `Only http and https addresses can be imported, not ${url.protocol.replace(':', '')}.`);
  }
  if (url.username || url.password) {
    throw new FetchBlockedError('credentials', 'Addresses with a user name or password in them cannot be imported.');
  }
  const port = portOf(url);
  if (!opts.anyPort && !ALLOWED_PORTS.includes(port)) {
    throw new FetchBlockedError('bad_port', `Port ${port} is not allowed. Pages are imported from the standard web ports only.`, { port });
  }
  // WHATWG URL has already normalized exotic IPv4 spellings (2130706433, 0x7f.1, 0177.0.0.1).
  const host = hostOf(url);
  const bare = host.startsWith('[') ? host.slice(1, -1) : host;
  if (ipaddr.isValid(bare)) {
    if (!isPublicAddress(bare)) {
      throw new FetchBlockedError('blocked_address', `${bare} is not a public internet address, so it cannot be imported.`, { address: bare });
    }
  } else if (BLOCKED_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix)) || !host.includes('.')) {
    throw new FetchBlockedError('blocked_host', `${host} is an internal host name, so it cannot be imported.`, { host });
  }
  return url;
}

function hostAllowed(host: string, allowHosts: readonly string[]): boolean {
  return allowHosts.some((entry) => {
    const rule = entry.trim().toLowerCase().replace(/\.$/, '');
    if (!rule) return false;
    if (rule.startsWith('*.')) return host.endsWith(rule.slice(1)) && host.length > rule.length - 1;
    return host === rule;
  });
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

/** A `dns.lookup`-compatible function that never hands out a non-public address. */
export function guardedLookup(resolver: LookupFunction = dns.lookup as LookupFunction): LookupFunction {
  return ((hostname: string, optionsOrCallback: dns.LookupOptions | LookupCallback, maybeCallback?: LookupCallback) => {
    const options: dns.LookupOptions = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;
    const callback = (typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback) as LookupCallback;
    const onAnswer: LookupCallback = (err, addresses) => {
      if (err) {
        callback(new FetchBlockedError('dns_failed', `The host name ${hostname} could not be found.`), '', 0);
        return;
      }
      const list: dns.LookupAddress[] = Array.isArray(addresses) ? addresses : [{ address: String(addresses), family: ipaddr.IPv6.isValid(String(addresses)) ? 6 : 4 }];
      const bad = list.find((a) => !isPublicAddress(a.address));
      if (bad || list.length === 0) {
        callback(
          new FetchBlockedError('blocked_address', `${hostname} points to an address that is not on the public internet, so it cannot be imported.`, {
            host: hostname,
            address: bad?.address,
          }),
          '',
          0,
        );
        return;
      }
      if (options.all) callback(null, list);
      else callback(null, list[0]!.address, list[0]!.family);
    };
    (resolver as unknown as (h: string, o: dns.LookupOptions, cb: LookupCallback) => void)(hostname, { ...options, all: true }, onAnswer);
  }) as unknown as LookupFunction;
}

interface HopContext {
  deadline: number;
  skipGuard: boolean;
  resolver?: LookupFunction;
  userAgent: string;
}

type Response = IncomingMessage & { remoteAddress?: string };

const TOO_SLOW = 'The page took too long to respond.';

function requestOnce(url: URL, ctx: HopContext): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const remaining = ctx.deadline - performance.now();
    if (remaining <= 0) {
      reject(new FetchBlockedError('timeout', TOO_SLOW));
      return;
    }
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(url, {
      method: 'GET',
      // A fresh socket per request: a connection validated for one host is never reused for another.
      agent: false,
      lookup: ctx.skipGuard ? (ctx.resolver ?? (dns.lookup as LookupFunction)) : guardedLookup(ctx.resolver),
      headers: {
        'user-agent': ctx.userAgent,
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en',
      },
      timeout: remaining,
    });
    const timer = setTimeout(() => req.destroy(new FetchBlockedError('timeout', TOO_SLOW)), remaining);
    req.on('timeout', () => req.destroy(new FetchBlockedError('timeout', TOO_SLOW)));
    req.on('socket', (socket) => {
      socket.once('connect', () => {
        if (!ctx.skipGuard && socket.remoteAddress && !isPublicAddress(socket.remoteAddress)) {
          req.destroy(
            new FetchBlockedError('blocked_address', `${hostOf(url)} connected to an address that is not on the public internet, so it cannot be imported.`, {
              address: socket.remoteAddress,
            }),
          );
        }
      });
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        error instanceof FetchBlockedError
          ? error
          : new FetchBlockedError('network', `The page could not be reached (${error.code ?? 'connection error'}).`, { cause: error.code ?? error.message }),
      );
    });
    req.on('response', (res) => {
      clearTimeout(timer);
      resolve(Object.assign(res, { remoteAddress: res.socket?.remoteAddress }));
    });
    req.end();
  });
}

function readBody(res: IncomingMessage, maxBytes: number, deadline: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
    let stream: Readable = res;
    if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
    else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
    else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());
    else if (encoding && encoding !== 'identity') {
      res.destroy();
      reject(new FetchBlockedError('network', `The page uses a compression format (${encoding.slice(0, 20)}) that cannot be imported.`));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error: FetchBlockedError | null, value?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        res.destroy();
        if (stream !== res) stream.destroy();
        reject(error);
      } else {
        resolve(value as Buffer);
      }
    };
    const timer = setTimeout(
      () => finish(new FetchBlockedError('timeout', 'The page took too long to download.')),
      Math.max(1, deadline - performance.now()),
    );
    stream.on('data', (chunk: Buffer) => {
      // Decompressed bytes are what count: a small compressed body can expand enormously.
      size += chunk.length;
      if (size > maxBytes) {
        finish(new FetchBlockedError('too_large', `The page is larger than the import limit of ${Math.round(maxBytes / 1024)} KB.`, { maxBytes }));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => finish(null, Buffer.concat(chunks)));
    const onError = (error: NodeJS.ErrnoException) =>
      finish(new FetchBlockedError('network', `The download did not finish (${error.code ?? 'connection error'}).`, { cause: error.code ?? error.message }));
    stream.on('error', onError);
    res.on('error', onError);
  });
}

function positive(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`${name} must be a non-negative number.`);
  return value;
}

/**
 * Fetch one HTML page from a public address. Throws a FetchBlockedError with a stable `code`
 * for anything refused or failed; the message can be shown to the owner as it is.
 */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const hooks = opts.testOnly;
  if (hooks && process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
    throw new Error('safeFetch test hooks can only be used in a test run.');
  }
  const timeoutMs = positive(opts.timeoutMs, DEFAULT_FETCH_LIMITS.timeoutMs, 'timeoutMs');
  const maxBytes = positive(opts.maxBytes, DEFAULT_FETCH_LIMITS.maxBytes, 'maxBytes');
  const maxRedirects = positive(opts.maxRedirects, DEFAULT_FETCH_LIMITS.maxRedirects, 'maxRedirects');
  const contentTypes = opts.contentTypes ?? DEFAULT_FETCH_LIMITS.contentTypes;
  const allowHosts = (opts.allowHosts ?? []).filter((h) => h.trim());
  const deadline = performance.now() + timeoutMs;
  const redirects: string[] = [];

  let current = rawUrl;
  let base: URL | undefined;
  for (let hop = 0; ; hop++) {
    let parsed: URL;
    try {
      parsed = base ? new URL(current, base) : new URL(current);
    } catch {
      throw new FetchBlockedError(hop ? 'bad_redirect' : 'bad_url', hop ? 'The page redirected to an address that is not valid.' : 'That is not a valid web address.');
    }
    const skipGuard = Boolean(hooks?.allowUnsafeHostPorts?.includes(`${parsed.hostname}:${portOf(parsed)}`));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new FetchBlockedError('bad_scheme', `Only http and https addresses can be imported, not ${parsed.protocol.replace(':', '')}.`);
    }
    const url = skipGuard ? parsed : validateUrl(parsed.href, { anyPort: hooks?.anyPort });
    if (!skipGuard && allowHosts.length > 0 && !hostAllowed(hostOf(url), allowHosts)) {
      throw new FetchBlockedError('host_not_allowed', `${hostOf(url)} is not on this workspace's list of approved import hosts.`, { host: hostOf(url) });
    }

    const res = await requestOnce(url, { deadline, skipGuard, resolver: hooks?.resolver, userAgent: DEFAULT_FETCH_LIMITS.userAgent });
    const status = res.statusCode ?? 0;
    if (REDIRECT_STATUS.has(status)) {
      res.destroy();
      const location = res.headers.location;
      if (!location) throw new FetchBlockedError('bad_redirect', 'The page redirected without saying where to.');
      if (hop >= maxRedirects) throw new FetchBlockedError('too_many_redirects', `The page redirected more than ${maxRedirects} times.`);
      redirects.push(url.href);
      base = url;
      current = location;
      continue;
    }
    if (status < 200 || status >= 300) {
      res.destroy();
      throw new FetchBlockedError('http_error', `The page answered with HTTP status ${status}.`, { status });
    }
    const contentTypeHeader = String(res.headers['content-type'] ?? '');
    const contentType = (contentTypeHeader.split(';')[0] ?? '').trim().toLowerCase();
    if (!contentTypes.includes(contentType)) {
      res.destroy();
      throw new FetchBlockedError('bad_content_type', `The address returned ${contentType ? `"${contentType.slice(0, 60)}"` : 'no content type'}, not an HTML page.`, {
        contentType,
      });
    }
    const declared = Number(res.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes && !res.headers['content-encoding']) {
      res.destroy();
      throw new FetchBlockedError('too_large', `The page is larger than the import limit of ${Math.round(maxBytes / 1024)} KB.`, { maxBytes });
    }
    const body = await readBody(res, maxBytes, deadline);

    let charset = /charset\s*=\s*"?([^";\s]+)/i.exec(contentTypeHeader)?.[1]?.toLowerCase();
    charset ??= /<meta[^>]+charset\s*=\s*["']?([a-z0-9_-]+)/i.exec(body.subarray(0, 2048).toString('latin1'))?.[1]?.toLowerCase() ?? 'utf-8';
    let text: string;
    try {
      text = new TextDecoder(charset, { fatal: false }).decode(body);
    } catch {
      charset = 'utf-8';
      text = new TextDecoder('utf-8').decode(body);
    }
    return {
      finalUrl: url.href,
      status,
      contentType,
      charset,
      bytes: body.length,
      body,
      text,
      redirects,
      remoteAddress: res.remoteAddress ?? null,
    };
  }
}
