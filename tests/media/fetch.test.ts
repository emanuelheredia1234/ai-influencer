import { readFileSync } from 'node:fs';
import http, { type Server } from 'node:http';
import type { AddressInfo, LookupFunction } from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FetchBlockedError, isPublicAddress, safeFetch, validateUrl, type FetchErrorCode, type SafeFetchOptions } from '@/server/media';

const PRODUCT_HTML = readFileSync(path.join(process.cwd(), 'tests/fixtures/media/product-page.html'), 'utf8');

/**
 * The fixture server listens on 127.0.0.1 only. The production path refuses that address, so
 * tests that need to reach it name it in the test-only hook; every other case runs with the
 * guard exactly as production has it. No test touches the real network.
 */
let server: Server;
let port = 0;
let local = '';
const openSockets = new Set<import('node:net').Socket>();

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const html = (body: string | Buffer, extra: Record<string, string> = {}) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...extra });
      res.end(body);
    };
    switch (url.pathname) {
      case '/product':
        return html(PRODUCT_HTML);
      case '/gzip':
        return html(zlib.gzipSync(PRODUCT_HTML), { 'content-encoding': 'gzip' });
      case '/brotli':
        return html(zlib.brotliCompressSync(PRODUCT_HTML), { 'content-encoding': 'br' });
      case '/redirect-metadata':
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        return res.end();
      case '/redirect-loopback6':
        res.writeHead(302, { location: `http://[::1]:${port}/product` });
        return res.end();
      case '/redirect-private':
        res.writeHead(307, { location: 'http://10.0.0.5/admin' });
        return res.end();
      case '/redirect-elsewhere':
        res.writeHead(302, { location: 'http://other.example/landing' });
        return res.end();
      case '/redirect-file':
        res.writeHead(302, { location: 'file:///etc/passwd' });
        return res.end();
      case '/redirect-loop':
        res.writeHead(302, { location: `/redirect-loop?n=${Number(url.searchParams.get('n') ?? 0) + 1}` });
        return res.end();
      case '/redirect-ok':
        res.writeHead(301, { location: '/product' });
        return res.end();
      case '/redirect-nowhere':
        res.writeHead(302);
        return res.end();
      case '/big': {
        res.writeHead(200, { 'content-type': 'text/html' });
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        let n = 0;
        const timer = setInterval(() => {
          res.write(chunk);
          if (++n > 400) {
            clearInterval(timer);
            res.end();
          }
        }, 1);
        res.on('close', () => clearInterval(timer));
        return;
      }
      case '/declared-big':
        res.writeHead(200, { 'content-type': 'text/html', 'content-length': String(50 * 1024 * 1024) });
        return res.end();
      case '/gzip-bomb':
        // 20 MB of "a" is about 20 KB on the wire.
        return html(zlib.gzipSync(Buffer.alloc(20 * 1024 * 1024, 0x61)), { 'content-encoding': 'gzip' });
      case '/slow':
        res.writeHead(200, { 'content-type': 'text/html' });
        res.write('<html>');
        return; // never ends
      case '/binary':
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(Buffer.alloc(100));
      case '/latin1':
        res.writeHead(200, { 'content-type': 'text/html; charset=iso-8859-1' });
        return res.end(Buffer.from('<html><head><title>Caf\xe9 planner \xa39</title></head><body><h1>Caf\xe9</h1><p>Price \xa39.50</p></body></html>', 'latin1'));
      default:
        res.writeHead(404, { 'content-type': 'text/html' });
        return res.end('<h1>not found</h1>');
    }
  });
  server.on('connection', (socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  local = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  for (const socket of openSockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function blocked(url: string, opts: SafeFetchOptions = {}): Promise<FetchErrorCode | 'fetched'> {
  try {
    await safeFetch(url, { timeoutMs: 3000, ...opts });
    return 'fetched';
  } catch (error) {
    expect(error, url).toBeInstanceOf(FetchBlockedError);
    return (error as FetchBlockedError).code;
  }
}

/** Lifts only the port rule, so the address rule is what the case exercises. */
const anyPort = { testOnly: { anyPort: true } } satisfies SafeFetchOptions;
const fakeDns = (answers: { address: string; family: number }[]): LookupFunction =>
  ((_host: string, options: { all?: boolean }, callback: (err: null, address: unknown, family?: number) => void) => {
    if (options.all) callback(null, answers);
    else callback(null, answers[0]!.address, answers[0]!.family);
  }) as unknown as LookupFunction;

describe('safeFetch guard (production path)', () => {
  it('refuses loopback, private, link-local, metadata and IPv6-equivalent addresses', async () => {
    // The first two are really listening: only the guard stands between the caller and the page.
    expect(await blocked(`${local}/product`, anyPort)).toBe('blocked_address');
    expect(await blocked(`${local}/product`)).toBe('bad_port');
    const cases: [string, FetchErrorCode, SafeFetchOptions?][] = [
      [`http://[::1]:${port}/product`, 'blocked_address', anyPort],
      ['http://169.254.169.254/latest/meta-data/', 'blocked_address'],
      [`http://localhost:${port}/product`, 'blocked_host', anyPort],
      // Three spellings the URL parser turns into 127.0.0.1.
      [`http://2130706433:${port}/product`, 'blocked_address', anyPort],
      [`http://0x7f.0.0.1:${port}/product`, 'blocked_address', anyPort],
      [`http://0177.0.0.1:${port}/product`, 'blocked_address', anyPort],
      [`http://[::ffff:127.0.0.1]:${port}/product`, 'blocked_address', anyPort],
      ['http://[64:ff9b::7f00:1]/', 'blocked_address'],
      ['http://10.0.0.5/', 'blocked_address'],
      ['http://192.168.1.1/', 'blocked_address'],
      ['http://172.16.0.1/', 'blocked_address'],
      ['http://100.64.0.1/', 'blocked_address'],
      [`http://0.0.0.0:${port}/product`, 'blocked_address', anyPort],
      ['http://[fd00::1]/', 'blocked_address'],
      ['http://[fe80::1]/', 'blocked_address'],
      ['http://[::]/', 'blocked_address'],
      ['http://224.0.0.1/', 'blocked_address'],
      ['http://metadata.google.internal/computeMetadata/v1/', 'blocked_host'],
      ['http://intranet/', 'blocked_host'],
      ['http://printer.local/', 'blocked_host'],
    ];
    for (const [url, code, opts] of cases) expect(await blocked(url, opts), url).toBe(code);
  });

  it('accepts only http and https, without credentials, on the standard ports', async () => {
    expect(await blocked('file:///etc/passwd')).toBe('bad_scheme');
    expect(await blocked('ftp://example.com/x')).toBe('bad_scheme');
    expect(await blocked('gopher://127.0.0.1:6379/_x')).toBe('bad_scheme');
    expect(await blocked('javascript:alert(1)')).toBe('bad_scheme');
    expect(await blocked('http://user:pw@example.com/')).toBe('credentials');
    expect(await blocked('http://example.com:6379/')).toBe('bad_port');
    expect(await blocked('not a url')).toBe('bad_url');
    expect(await blocked('')).toBe('bad_url');
  });

  it('checks every address a name resolves to, at connection time', async () => {
    const dns = (answers: { address: string; family: number }[], more: SafeFetchOptions['testOnly'] = {}): SafeFetchOptions => ({
      testOnly: { resolver: fakeDns(answers), ...more },
    });
    // A public-looking name that points inside: the classic DNS rebinding setup.
    expect(await blocked(`http://shop.example:${port}/product`, dns([{ address: '127.0.0.1', family: 4 }], { anyPort: true }))).toBe('blocked_address');
    expect(await blocked(`http://shop.example:${port}/product`, dns([{ address: '::1', family: 6 }], { anyPort: true }))).toBe('blocked_address');
    expect(await blocked('http://shop.example/', dns([{ address: '169.254.169.254', family: 4 }]))).toBe('blocked_address');
    // One public record and one private record: refused as a whole.
    expect(await blocked('http://shop.example/', dns([{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }]))).toBe('blocked_address');
    expect(await blocked('http://shop.example/', dns([]))).toBe('blocked_address');
  });

  it('applies the same rules to every redirect hop', async () => {
    // The first hop is the local server, named in the test hook; the hop after it is not.
    const hop1: SafeFetchOptions = { testOnly: { allowUnsafeHostPorts: [`127.0.0.1:${port}`], anyPort: true } };
    expect(await blocked(`${local}/redirect-metadata`, hop1)).toBe('blocked_address');
    expect(await blocked(`${local}/redirect-loopback6`, hop1)).toBe('blocked_address');
    expect(await blocked(`${local}/redirect-private`, hop1)).toBe('blocked_address');
    expect(await blocked(`${local}/redirect-file`, hop1)).toBe('bad_scheme');
    expect(await blocked(`${local}/redirect-loop`, hop1)).toBe('too_many_redirects');
    expect(await blocked(`${local}/redirect-loop`, { ...hop1, maxRedirects: 0 })).toBe('too_many_redirects');
    expect(await blocked(`${local}/redirect-nowhere`, hop1)).toBe('bad_redirect');
  });

  it('honors the workspace host allowlist on top of the address rules', async () => {
    expect(await blocked('http://other.example/', { allowHosts: ['shop.example'] })).toBe('host_not_allowed');
    expect(await blocked('http://evil-shop.example/', { allowHosts: ['*.shop.example'] })).toBe('host_not_allowed');
    expect(await blocked('http://shop.example/', { allowHosts: ['*.shop.example'] })).toBe('host_not_allowed');
    // An allowed host still has to resolve to a public address.
    const inside = { resolver: fakeDns([{ address: '10.0.0.1', family: 4 }]) };
    expect(await blocked('http://shop.example/', { allowHosts: ['Shop.Example'], testOnly: inside })).toBe('blocked_address');
    expect(await blocked('http://www.shop.example/', { allowHosts: ['*.shop.example'], testOnly: inside })).toBe('blocked_address');
    // A redirect that leaves the list is refused.
    const hop1 = { allowUnsafeHostPorts: [`127.0.0.1:${port}`], anyPort: true };
    expect(await blocked(`${local}/redirect-elsewhere`, { allowHosts: ['shop.example'], testOnly: hop1 })).toBe('host_not_allowed');
  });

  it('exposes the address and URL checks for direct use', () => {
    expect(isPublicAddress('93.184.216.34')).toBe(true);
    expect(isPublicAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);
    for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1', '::', '224.0.0.1', '::ffff:10.0.0.1', '2002:7f00:1::', 'not-an-ip']) {
      expect(isPublicAddress(address), address).toBe(false);
    }
    expect(validateUrl('https://shop.example/monday-map').hostname).toBe('shop.example');
    expect(() => validateUrl('https://shop.example:8443/')).toThrow(FetchBlockedError);
  });

  it('refuses the test hooks outside a test run', async () => {
    const env = process.env as Record<string, string | undefined>;
    const saved = { NODE_ENV: env.NODE_ENV, VITEST: env.VITEST };
    env.NODE_ENV = 'production';
    env.VITEST = '';
    try {
      await expect(safeFetch(`${local}/product`, { testOnly: { allowUnsafeHostPorts: [`127.0.0.1:${port}`] } })).rejects.toThrow(/only be used in a test run/);
      // Without hooks the production path still refuses the loopback server.
      expect(await blocked(`${local}/product`)).toBe('bad_port');
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete env[name];
        else env[name] = value;
      }
    }
  });
});

describe('safeFetch limits and decoding (local server through the test hook)', () => {
  const unsafe = (): SafeFetchOptions => ({ testOnly: { allowUnsafeHostPorts: [`127.0.0.1:${port}`] } });

  it('caps the decompressed size', async () => {
    expect(await blocked(`${local}/big`, { ...unsafe(), maxBytes: 1024 * 1024 })).toBe('too_large');
    expect(await blocked(`${local}/declared-big`, unsafe())).toBe('too_large');
    // About 20 KB on the wire, 20 MB once inflated.
    expect(await blocked(`${local}/gzip-bomb`, { ...unsafe(), maxBytes: 2 * 1024 * 1024 })).toBe('too_large');
  });

  it('stops at the deadline', async () => {
    const started = performance.now();
    expect(await blocked(`${local}/slow`, { ...unsafe(), timeoutMs: 600 })).toBe('timeout');
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(550);
    expect(elapsed).toBeLessThan(1500);
  });

  it('accepts HTML only and reports HTTP errors', async () => {
    expect(await blocked(`${local}/binary`, unsafe())).toBe('bad_content_type');
    expect(await blocked(`${local}/nope`, unsafe())).toBe('http_error');
  });

  it('follows a same-site redirect and decodes compressed and non-UTF-8 pages', async () => {
    const page = await safeFetch(`${local}/redirect-ok`, unsafe());
    expect(page.status).toBe(200);
    expect(page.redirects).toEqual([`${local}/redirect-ok`]);
    expect(page.finalUrl).toBe(`${local}/product`);
    expect(page.contentType).toBe('text/html');
    expect(page.charset).toBe('utf-8');
    expect(page.text).toBe(PRODUCT_HTML);
    expect(page.bytes).toBe(Buffer.byteLength(PRODUCT_HTML));
    expect(page.remoteAddress).toBe('127.0.0.1');

    expect((await safeFetch(`${local}/gzip`, unsafe())).text).toBe(PRODUCT_HTML);
    expect((await safeFetch(`${local}/brotli`, unsafe())).text).toBe(PRODUCT_HTML);

    const latin = await safeFetch(`${local}/latin1`, unsafe());
    expect(latin.charset).toBe('iso-8859-1');
    expect(latin.text).toContain('Café planner £9');
  });
});
