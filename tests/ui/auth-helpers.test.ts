import { describe, expect, it } from 'vitest';
import { clientKeyFrom } from '@/app/(auth)/_lib/client-key';
import { safeNextPath } from '@/app/(auth)/_lib/next-path';

describe('safeNextPath', () => {
  it('keeps a path on this site, with its query and fragment', () => {
    expect(safeNextPath('/app')).toBe('/app');
    expect(safeNextPath('/app/orders/ord_ABC?tab=events#refunds')).toBe('/app/orders/ord_ABC?tab=events#refunds');
    expect(safeNextPath('/invite/abc123')).toBe('/invite/abc123');
  });

  it('falls back to the console for anything that could leave the site', () => {
    const hostile = [
      'https://evil.example',
      'http://evil.example/app',
      '//evil.example',
      '//evil.example/app',
      '/\\evil.example',
      '\\\\evil.example',
      '/\\/evil.example',
      'javascript:alert(1)',
      'data:text/html,hi',
      'evil.example',
      'app',
      '/app\n//evil.example',
      '/\t/evil.example',
      '/app\u0000',
      ' /app',
    ];
    for (const value of hostile) {
      const result = safeNextPath(value);
      expect(result.startsWith('/'), value).toBe(true);
      expect(result.startsWith('//'), value).toBe(false);
      expect(result.includes('\\'), value).toBe(false);
      // Resolved against any origin, the result stays on that origin.
      expect(new URL(result, 'https://studio.example').origin, value).toBe('https://studio.example');
    }
    expect(safeNextPath('https://evil.example')).toBe('/app');
    expect(safeNextPath('//evil.example')).toBe('/app');
    expect(safeNextPath('/\\evil.example')).toBe('/app');
  });

  it('falls back for missing, non-string or oversized values', () => {
    expect(safeNextPath(undefined)).toBe('/app');
    expect(safeNextPath(null)).toBe('/app');
    expect(safeNextPath('')).toBe('/app');
    expect(safeNextPath(['/app/orders'])).toBe('/app');
    expect(safeNextPath(`/app/${'x'.repeat(600)}`)).toBe('/app');
  });

  it('does not send a signed-in person back to an auth page or into the API', () => {
    expect(safeNextPath('/login')).toBe('/app');
    expect(safeNextPath('/login?next=/login')).toBe('/app');
    expect(safeNextPath('/register')).toBe('/app');
    expect(safeNextPath('/api/health')).toBe('/app');
    expect(safeNextPath('/logins')).toBe('/logins');
  });

  it('uses the fallback it is given', () => {
    expect(safeNextPath('https://evil.example', '/app/settings')).toBe('/app/settings');
  });
});

describe('clientKeyFrom', () => {
  const headers = (values: Record<string, string>) => new Headers(values);

  it('takes the first forwarded address', () => {
    expect(clientKeyFrom(headers({ 'x-forwarded-for': '203.0.113.7, 10.0.0.2, 10.0.0.1' }))).toBe('203.0.113.7');
    expect(clientKeyFrom(headers({ 'x-forwarded-for': '2001:DB8::1' }))).toBe('2001:db8::1');
  });

  it('falls back to x-real-ip', () => {
    expect(clientKeyFrom(headers({ 'x-real-ip': '198.51.100.4' }))).toBe('198.51.100.4');
  });

  it('gives no key when no address is reported', () => {
    expect(clientKeyFrom(headers({}))).toBeUndefined();
    expect(clientKeyFrom(headers({ 'x-forwarded-for': '' }))).toBeUndefined();
    expect(clientKeyFrom(headers({ 'x-forwarded-for': 'unknown' }))).toBeUndefined();
  });

  it('cannot be made long or made to carry text', () => {
    const key = clientKeyFrom(headers({ 'x-forwarded-for': `${'9'.repeat(500)}<script>` }));
    expect(key).toHaveLength(45);
    expect(key).toMatch(/^[0-9a-f:.]+$/);
  });
});
