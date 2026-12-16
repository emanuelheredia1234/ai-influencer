import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
} from 'node:crypto';

/* ───────────── app secret ─────────────
 * APP_SECRET (env) is the root key for signatures and for encrypting stored credentials.
 * When it is missing the database bootstrap installs a fallback via `setAppSecret`
 * (see src/db/client.ts) and the app reports that on Settings → Connections.
 */

// Kept on globalThis: Next.js loads this module once per route bundle, while the database
// bootstrap that installs the fallback secret runs once per process.
const secretState = ((globalThis as unknown as { __studioAppSecret?: SecretState }).__studioAppSecret ??= {
  secret: null,
  source: null,
  keys: new Map<string, Buffer>(),
});

interface SecretState {
  secret: string | null;
  source: 'env' | 'fallback' | 'test' | null;
  keys: Map<string, Buffer>;
}

export function setAppSecret(secret: string, source: 'env' | 'fallback' | 'test'): void {
  if (secret.length < 16) throw new Error('APP_SECRET must be at least 16 characters.');
  secretState.secret = secret;
  secretState.source = source;
  secretState.keys.clear();
}

export function appSecretSource(): 'env' | 'fallback' | 'test' | null {
  if (secretState.source) return secretState.source;
  return process.env.APP_SECRET ? 'env' : null;
}

function rootSecret(): string {
  if (secretState.secret) return secretState.secret;
  const env = process.env.APP_SECRET;
  if (env && env.length >= 16) {
    secretState.secret = env;
    secretState.source = 'env';
    return env;
  }
  throw new Error('App secret is not initialized. Set APP_SECRET or open the database first.');
}

const keyCache = secretState.keys;

/** Derive an independent 32-byte key per purpose so one leaked use cannot forge another. */
function derivedKey(purpose: string): Buffer {
  const secret = rootSecret();
  const hit = keyCache.get(purpose);
  if (hit) return hit;
  const key = Buffer.from(hkdfSync('sha256', secret, 'ai-influencer-studio', purpose, 32));
  keyCache.set(purpose, key);
  return key;
}

/* ───────────── hashing ───────────── */

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Hash of an opaque bearer token for storage; the raw token is never stored. */
export function hashToken(token: string): string {
  return sha256Hex(`token:${token}`);
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/* ───────────── passwords (scrypt) ───────────── */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

function scrypt(password: string, salt: Buffer, opts = SCRYPT): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, opts.keylen, { N: opts.N, r: opts.r, p: opts.p }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, keyB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(keyB64, 'base64url');
  const actual = await scrypt(password.normalize('NFKC'), Buffer.from(saltB64, 'base64url'), {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    keylen: expected.length,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/* ───────────── signatures ───────────── */

export function hmacHex(purpose: string, payload: string): string {
  return createHmac('sha256', derivedKey(`hmac:${purpose}`)).update(payload).digest('hex');
}

export function verifyHmacHex(purpose: string, payload: string, signature: string): boolean {
  return safeEqual(hmacHex(purpose, payload), signature);
}

/**
 * Compact signed token: base64url(JSON payload) + "." + HMAC. Stateless; carries its own expiry.
 * Use for values that must survive a round trip through the browser unmodified.
 */
export function signPayload<T extends object>(purpose: string, payload: T, expiresAt: Date): string {
  const body = Buffer.from(JSON.stringify({ p: payload, e: expiresAt.getTime() })).toString('base64url');
  return `${body}.${hmacHex(purpose, body)}`;
}

export function verifyPayload<T extends object>(purpose: string, token: string, now: Date): T | null {
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!verifyHmacHex(purpose, body, signature)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { p: T; e: number };
    if (typeof parsed.e !== 'number' || parsed.e < now.getTime()) return null;
    return parsed.p;
  } catch {
    return null;
  }
}

/* ───────────── secret encryption (AES-256-GCM) ───────────── */

/** Encrypt a credential for storage. Output: `v1.<iv>.<tag>.<ciphertext>` (base64url parts). */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derivedKey('encrypt:secrets'), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}

export function decryptSecret(stored: string): string {
  const [version, ivB64, tagB64, dataB64] = stored.split('.');
  if (version !== 'v1' || !ivB64 || !tagB64 || dataB64 === undefined) throw new Error('Unreadable stored secret.');
  const decipher = createDecipheriv('aes-256-gcm', derivedKey('encrypt:secrets'), Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
}

/** Show only enough of a credential to recognize it, e.g. `sk_test_…4f2a`. */
export function maskSecret(secret: string): string {
  if (secret.length <= 8) return '••••';
  const prefix = secret.match(/^[a-z]{2,6}_(?:test|live)_/i)?.[0] ?? secret.slice(0, 3);
  return `${prefix}…${secret.slice(-4)}`;
}
