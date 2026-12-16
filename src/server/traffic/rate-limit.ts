/**
 * Rate limit for the anonymous beacon (/api/t): the session handshake and event batches.
 *
 * Token buckets per process and in memory, like the sign-in limit in core: they slow a flood
 * down, they are not an accounting. Two buckets are drawn from together, one per caller
 * address and one per address + session, so one visitor cannot use up a shared address's
 * allowance (an office or mobile carrier NAT) and one address cannot open sessions without
 * end. The per-session event cap stored in the database (EVENTS_PER_SESSION_PER_MINUTE)
 * stays as the durable second layer.
 */
import { MINUTE } from '@/lib/time';

export type BeaconAction = 'handshake' | 'events';

interface Limit {
  /** Largest burst. */
  capacity: number;
  /** Tokens added per minute. */
  perMinute: number;
}

export const BEACON_LIMITS: Record<BeaconAction, { perSession: Limit; perAddress: Limit }> = {
  // A visitor opens a session once per page view; a reload loop is not a visitor.
  handshake: { perSession: { capacity: 20, perMinute: 20 }, perAddress: { capacity: 120, perMinute: 120 } },
  events: { perSession: { capacity: 60, perMinute: 60 }, perAddress: { capacity: 600, perMinute: 600 } },
};

const MAX_TRACKED_KEYS = 20_000;

interface Bucket {
  tokens: number;
  at: number;
}

const ref = globalThis as unknown as { __studioBeaconBuckets?: Map<string, Bucket> };
function buckets(): Map<string, Bucket> {
  return (ref.__studioBeaconBuckets ??= new Map());
}

/** Forget every bucket (tests). */
export function resetBeaconLimiter(): void {
  buckets().clear();
}

function level(bucket: Bucket | undefined, limit: Limit, at: number): number {
  if (!bucket) return limit.capacity;
  const refill = ((at - bucket.at) / MINUTE) * limit.perMinute;
  return Math.min(limit.capacity, bucket.tokens + Math.max(0, refill));
}

/**
 * The caller's address as the proxy reports it (first `X-Forwarded-For` entry), reduced to the
 * characters an IPv4 or IPv6 address can contain. Undefined when none is reported (local
 * development); then only the per-session bucket applies.
 */
export function beaconClientKey(headers: { get(name: string): string | null }): string | undefined {
  const raw = headers.get('x-forwarded-for')?.split(',')[0] ?? headers.get('x-real-ip') ?? '';
  const cleaned = raw.trim().toLowerCase().replace(/[^0-9a-f:.]/g, '').slice(0, 45);
  return cleaned.length >= 2 ? cleaned : undefined;
}

/**
 * Take one token from the address bucket and the address + session bucket of `action`.
 * Returns false, taking nothing, when either is empty. Synchronous on purpose: with no `await`
 * between the check and the take, requests that arrive together cannot all pass.
 * `session` is whatever identifies the visitor's session in the request (the session cookie
 * for a handshake, the session reference for events); null for a first visit.
 */
export function takeBeaconToken(input: { action: BeaconAction; clientKey?: string; session?: string | null; now: Date }): boolean {
  const store = buckets();
  const at = input.now.getTime();
  const limits = BEACON_LIMITS[input.action];
  const address = input.clientKey ?? '-';
  const session = (input.session ?? 'new').slice(0, 200);
  const keys: [string, Limit][] = [[`${input.action}|${address}|${session}`, limits.perSession]];
  if (input.clientKey) keys.push([`${input.action}|${address}`, limits.perAddress]);

  const levels = keys.map(([key, limit]) => level(store.get(key), limit, at));
  if (levels.some((tokens) => tokens < 1)) return false;
  keys.forEach(([key], i) => {
    // Re-insert so the map stays ordered least recently used first.
    store.delete(key);
    for (const oldest of store.keys()) {
      if (store.size < MAX_TRACKED_KEYS) break;
      store.delete(oldest);
    }
    store.set(key, { tokens: levels[i]! - 1, at });
  });
  return true;
}
