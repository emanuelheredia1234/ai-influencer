/** Where sign-in lands when no destination was asked for. */
export const DEFAULT_AFTER_SIGN_IN = '/app';

const BASE = 'http://studio.invalid';

/**
 * The destination to use after sign-in, taken from a `next` parameter. Only a path on this
 * site is accepted; anything that could leave it (another host, `//host`, a backslash trick,
 * a scheme, control characters) falls back to the console. Never redirect to the raw value.
 */
export function safeNextPath(value: unknown, fallback: string = DEFAULT_AFTER_SIGN_IN): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return fallback;
  // One leading slash, never two; no backslashes (browsers read `\` as `/`); no control characters.
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) return fallback;
  let url: URL;
  try {
    url = new URL(value, BASE);
  } catch {
    return fallback;
  }
  if (url.origin !== BASE || url.pathname.startsWith('//')) return fallback;
  // Signing in must not bounce straight back to an auth page or into an API route.
  if (/^\/(login|register|api)(\/|$)/.test(url.pathname)) return fallback;
  return `${url.pathname}${url.search}${url.hash}`;
}
