/**
 * Review (security): no page or route sends anti-framing or MIME-sniffing headers. Neither
 * next.config.ts (`headers()`) nor a proxy sets them. Checked against `next start` on the
 * current build: /login, /register and the console redirect answer with no
 * `X-Frame-Options`, no `Content-Security-Policy` (frame-ancestors), no
 * `X-Content-Type-Options` and no `Referrer-Policy`, and they do send `X-Powered-By: Next.js`.
 * Public pages that carry buttons (test checkout "Pay", order "Download", sample sign-up, sign-in)
 * can be framed by any site.
 *
 * Expected: a `headers()` rule for every path sets frame-ancestors (or X-Frame-Options) and
 * nosniff, and `poweredByHeader` is false. The Replit workspace preview needs framing by the
 * Replit origin only, so a fixed allowlist for that case is enough.
 */
import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';

async function headersFor(path: string): Promise<Map<string, string>> {
  const rules = (await nextConfig.headers?.()) ?? [];
  const out = new Map<string, string>();
  for (const rule of rules) {
    const pattern = new RegExp(`^${rule.source.replace(/:path\*/g, '.*').replace(/\(\.\*\)/g, '.*')}$`);
    if (!pattern.test(path)) continue;
    for (const h of rule.headers) out.set(h.key.toLowerCase(), h.value);
  }
  return out;
}

describe('review security: response headers', () => {
  it.each(['/login', '/app/settings/members', '/checkout/mock/ord_aaaaaaaaaaaaaaaa', '/order/abc', '/p/some-page'])(
    '%s may not be framed by other sites and is not MIME-sniffed',
    async (path) => {
      const headers = await headersFor(path);
      const csp = headers.get('content-security-policy') ?? '';
      const xfo = headers.get('x-frame-options') ?? '';
      expect(/frame-ancestors/.test(csp) || /^(deny|sameorigin)$/i.test(xfo)).toBe(true);
      expect(headers.get('x-content-type-options')).toBe('nosniff');
    },
  );

  it('does not advertise the framework', () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });
});
