/**
 * Typed access to the environment (ARCHITECTURE §14). Values are read at call time, not at
 * import time, so tests and scripts can change `process.env` before the first use.
 */

function read(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function flag(name: string, fallback: boolean): boolean {
  const value = read(name)?.toLowerCase();
  if (value === undefined) return fallback;
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

function oneOf<T extends string>(name: string, allowed: readonly T[]): T | undefined {
  const value = read(name)?.toLowerCase();
  return allowed.includes(value as T) ? (value as T) : undefined;
}

export type StorageDriverName = 'db' | 'fs' | 'memory';
export type LlmProviderName = 'anthropic' | 'gemini' | 'simulator';
export type EmailProviderName = 'log' | 'resend';

export const env = {
  /** Postgres connection string. Unset = embedded database in `.data/pglite`. */
  get databaseUrl(): string | undefined {
    return read('DATABASE_URL');
  },
  get appSecret(): string | undefined {
    return read('APP_SECRET');
  },
  /** Allow new workspaces after the first account exists. */
  get allowSignup(): boolean {
    return flag('ALLOW_SIGNUP', false);
  },
  get llmProvider(): LlmProviderName | undefined {
    return oneOf('LLM_PROVIDER', ['anthropic', 'gemini', 'simulator'] as const);
  },
  get anthropicApiKey(): string | undefined {
    return read('ANTHROPIC_API_KEY');
  },
  get geminiApiKey(): string | undefined {
    return read('GEMINI_API_KEY');
  },
  get llmModel(): string | undefined {
    return read('LLM_MODEL');
  },
  get uploadPostApiKey(): string | undefined {
    return read('UPLOAD_POST_API_KEY');
  },
  get stripeSecretKey(): string | undefined {
    return read('STRIPE_SECRET_KEY');
  },
  get stripeWebhookSecret(): string | undefined {
    return read('STRIPE_WEBHOOK_SECRET');
  },
  get emailProvider(): EmailProviderName | undefined {
    return oneOf('EMAIL_PROVIDER', ['log', 'resend'] as const);
  },
  get resendApiKey(): string | undefined {
    return read('RESEND_API_KEY');
  },
  get emailFrom(): string | undefined {
    return read('EMAIL_FROM');
  },
  /** Explicit storage driver. Unset = `db` with Postgres, `fs` with the embedded database. */
  get storageDriver(): StorageDriverName | undefined {
    return oneOf('STORAGE_DRIVER', ['db', 'fs', 'memory'] as const);
  },
  get storageDir(): string {
    return read('STORAGE_DIR') ?? '.data/storage';
  },
  /** Run the job worker inside the web process. */
  get runWorker(): boolean {
    return flag('RUN_WORKER', true);
  },
  get ffmpegPath(): string {
    return read('FFMPEG_PATH') ?? 'ffmpeg';
  },
  /** Create the demo workspace on first boot. */
  get seedDemo(): boolean {
    return flag('SEED_DEMO', true);
  },
  get port(): number {
    const port = Number(read('PORT'));
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : 3000;
  },
};

/** True for a production build or a published Replit deployment. */
export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production' || read('REPLIT_DEPLOYMENT') === '1';
}

/**
 * True inside the Replit workspace preview, where the app is shown in a cross-site frame.
 * A published deployment is opened as a normal top-level page and does not count.
 */
export function isReplitPreview(): boolean {
  return read('REPLIT_DEPLOYMENT') !== '1' && Boolean(read('REPLIT_DEV_DOMAIN'));
}

function firstDomain(list: string | undefined): string | undefined {
  return list
    ?.split(',')
    .map((d) => d.trim())
    .find(Boolean);
}

function normalizeUrl(url: string): string {
  const withScheme = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  return withScheme.replace(/\/+$/, '');
}

/**
 * The public base URL the deployment is configured with, without a trailing slash: `APP_URL`,
 * else the Replit domain (the published domain for a deployment, the dev domain in the
 * workspace). Undefined when neither is set: callers that must not guess a host (the landing
 * page's `metadataBase`) use this instead of `appUrl()`.
 */
export function configuredAppUrl(): string | undefined {
  const explicit = read('APP_URL');
  if (explicit) return normalizeUrl(explicit);

  const published = firstDomain(read('REPLIT_DOMAINS'));
  const dev = read('REPLIT_DEV_DOMAIN');
  const replit = read('REPLIT_DEPLOYMENT') === '1' ? (published ?? dev) : (dev ?? published);
  return replit ? normalizeUrl(replit) : undefined;
}

/**
 * Public base URL without a trailing slash: `APP_URL`, else the Replit domain (the published
 * domain for a deployment, the dev domain in the workspace), else `http://localhost:PORT`.
 */
export function appUrl(): string {
  return configuredAppUrl() ?? `http://localhost:${env.port}`;
}
