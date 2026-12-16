/**
 * A key for the sign-in rate limit, taken from the address the proxy reports for the caller.
 *
 * It uses the first entry of `X-Forwarded-For`. A caller can put anything there, so this key
 * is only the weaker of the two limits: the limit per email address does not depend on it.
 * The last entry would resist forging behind exactly one proxy, but behind two it would be
 * the inner proxy's address, and five wrong passwords from anyone would then lock sign-in
 * for everyone. Returns undefined when no address is reported (local development).
 */
export function clientKeyFrom(headers: { get(name: string): string | null }): string | undefined {
  const raw = headers.get('x-forwarded-for')?.split(',')[0] ?? headers.get('x-real-ip') ?? '';
  // Keep only what an IPv4 or IPv6 address can contain, so the key cannot grow or carry text.
  const cleaned = raw.trim().toLowerCase().replace(/[^0-9a-f:.]/g, '').slice(0, 45);
  return cleaned.length >= 2 ? cleaned : undefined;
}
