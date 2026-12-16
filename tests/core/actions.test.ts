import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { appUrl, env, isProduction, isReplitPreview } from '@/lib/env';
import { BlockedError, ConflictError, ForbiddenError, NestedScopeError, NotFoundError, ValidationError } from '@/lib/errors';
import { formDataToObject, isNextControlFlowError, parseForm, runAction, type ActionResult } from '@/server/core/actions';
import { approveBudget, getBudgetSummary } from '@/server/core/budget';
import { requireRole } from '@/server/core/context';
import { assertNotPaused, pauseWorkspace } from '@/server/core/policy';
import { useTestDb } from '../helpers/db';
import { asRole, createTestWorkspace, fixedClock } from '../helpers/factories';

function redirectError(url: string): Error {
  return Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;replace;${url};307;` });
}

describe('runAction', () => {
  it('returns the data of a successful action', async () => {
    const result: ActionResult<{ id: string }> = await runAction(async () => ({ id: 'cmp_1' }));
    expect(result).toEqual({ ok: true, data: { id: 'cmp_1' } });
    expect(await runAction(async () => undefined)).toEqual({ ok: true, data: undefined });
  });

  it('turns expected failures into a result the form can show', async () => {
    const cases: [Error, string][] = [
      [new ValidationError('Enter a name.'), 'invalid'],
      [new ForbiddenError(), 'forbidden'],
      [new NotFoundError('Campaign'), 'not_found'],
      [new ConflictError('Already decided.'), 'conflict'],
      [new BlockedError('budget_hold', '$0.00 is left this month.'), 'budget_hold'],
      [new BlockedError('paused', 'Marketing work is paused.'), 'paused'],
    ];
    for (const [error, code] of cases) {
      const result = await runAction(async () => {
        throw error;
      });
      expect(result).toEqual({ ok: false, code, message: error.message });
    }
    const withFields = await runAction(async () => {
      throw new ValidationError('Enter a name.', { fieldErrors: { name: ['Enter a name.'], price: [], other: 'ignored' } });
    });
    expect(withFields).toEqual({
      ok: false,
      code: 'invalid',
      message: 'Enter a name.',
      fieldErrors: { name: ['Enter a name.'] },
    });
  });

  it('lets Next control flow and real bugs through untouched', async () => {
    const redirect = redirectError('/app/campaigns/cmp_1');
    await expect(
      runAction(async () => {
        throw redirect;
      }),
    ).rejects.toBe(redirect);
    const notFound = Object.assign(new Error('NEXT_HTTP_ERROR_FALLBACK;404'), { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' });
    await expect(
      runAction(async () => {
        throw notFound;
      }),
    ).rejects.toBe(notFound);
    const bug = new TypeError('undefined is not a function');
    await expect(
      runAction(async () => {
        throw bug;
      }),
    ).rejects.toBe(bug);
    const nested = new NestedScopeError('workspace(ws_a)', 'system');
    await expect(
      runAction(async () => {
        throw nested;
      }),
    ).rejects.toBe(nested);

    expect(isNextControlFlowError(redirect)).toBe(true);
    expect(isNextControlFlowError(notFound)).toBe(true);
    expect(isNextControlFlowError(Object.assign(new Error('x'), { digest: 'DYNAMIC_SERVER_USAGE' }))).toBe(true);
    expect(isNextControlFlowError(bug)).toBe(false);
    expect(isNextControlFlowError(Object.assign(new Error('x'), { digest: '1234567' }))).toBe(false);
    expect(isNextControlFlowError(null)).toBe(false);
    expect(isNextControlFlowError('NEXT_REDIRECT')).toBe(false);
  });
});

describe('a server action end to end', () => {
  useTestDb();

  // The shape every action has: parse → context → role → one domain call → result.
  const budgetForm = z.object({ period: z.string(), capMinor: z.coerce.number(), fixedMinor: z.coerce.number() });
  function form(values: Record<string, string>): FormData {
    const data = new FormData();
    for (const [key, value] of Object.entries(values)) data.append(key, value);
    return data;
  }

  it('returns domain results and domain refusals as values', async () => {
    const clock = fixedClock('2026-12-10T18:00:00.000Z');
    const { ctx } = await createTestWorkspace({ now: clock.now });
    const approve = (who: typeof ctx, data: FormData) =>
      runAction(async () => {
        const input = parseForm(budgetForm, data);
        requireRole(who, 'owner');
        return approveBudget(who, input);
      });

    const denied = await approve(asRole(ctx, 'editor'), form({ period: '2026-12', capMinor: '9900', fixedMinor: '3000' }));
    expect(denied).toEqual({ ok: false, code: 'forbidden', message: 'Only the workspace owner can do that.' });
    expect(await getBudgetSummary(ctx)).toBeNull();

    const invalid = await approve(ctx, form({ period: 'December', capMinor: '9900', fixedMinor: '3000' }));
    expect(invalid).toMatchObject({ ok: false, code: 'invalid', message: 'Use a month like 2026-12.' });

    const approved = await approve(ctx, form({ period: '2026-12', capMinor: '9900', fixedMinor: '3000' }));
    expect(approved).toMatchObject({ ok: true, data: { capMinor: 9900, availableMinor: 6900 } });

    // A business stop is an expected outcome, not an error page.
    await pauseWorkspace(ctx, 'Paused for review');
    const blocked = await runAction(async () => assertNotPaused(ctx, 'marketing'));
    expect(blocked).toMatchObject({ ok: false, code: 'paused' });
  });
});

describe('parseForm', () => {
  const schema = z.object({
    name: z.string().trim().min(1, 'Enter a campaign name.'),
    capMinor: z.coerce.number().int().min(0).optional(),
    note: z.string().optional(),
    channels: z.array(z.enum(['tiktok', 'instagram', 'youtube'])).default([]),
    noAds: z
      .string()
      .optional()
      .transform((v) => v === 'on'),
  });

  function form(entries: [string, string | File][]): FormData {
    const data = new FormData();
    for (const [key, value] of entries) data.append(key, value);
    return data;
  }

  it('parses a submitted form against a schema', () => {
    const parsed = parseForm(
      schema,
      form([
        ['name', '  Monday Map launch '],
        ['capMinor', '9900'],
        ['note', '   '],
        ['channels', 'tiktok'],
        ['channels', 'youtube'],
        ['noAds', 'on'],
        ['$ACTION_ID_abc', 'internal'],
      ]),
    );
    expect(parsed).toEqual({ name: 'Monday Map launch', capMinor: 9900, channels: ['tiktok', 'youtube'], noAds: true });
  });

  it('treats blank fields as not given and [] names as lists', () => {
    expect(
      parseForm(
        schema,
        form([
          ['name', 'x'],
          ['capMinor', ''],
        ]),
      ),
    ).toEqual({ name: 'x', channels: [], noAds: false });
    expect(
      parseForm(
        schema,
        form([
          ['name', 'x'],
          ['channels[]', 'instagram'],
        ]),
      ).channels,
    ).toEqual(['instagram']);
    const file = new File(['%PDF'], 'Monday Map.pdf', { type: 'application/pdf' });
    const object = formDataToObject(
      form([
        ['file', file],
        ['empty', new File([], '')],
        ['tags[]', 'a'],
      ]),
    );
    expect(object.file).toBeInstanceOf(File);
    expect(object).not.toHaveProperty('empty');
    expect(object.tags).toEqual(['a']);
  });

  it('throws a ValidationError with a message per field', async () => {
    const attempt = () =>
      parseForm(
        schema,
        form([
          ['name', ' '],
          ['capMinor', 'twelve'],
          ['channels', 'myspace'],
        ]),
      );
    expect(attempt).toThrow(ValidationError);
    const result = await runAction(async () => attempt());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('invalid');
      expect(Object.keys(result.fieldErrors ?? {}).sort()).toEqual(['capMinor', 'channels', 'name']);
    }
    const missing = await runAction(async () =>
      parseForm(z.object({ name: z.string().min(1, 'Enter a campaign name.') }), form([['name', 'ok']])),
    );
    expect(missing).toEqual({ ok: true, data: { name: 'ok' } });
  });
});

describe('env', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    for (const key of [
      'APP_URL',
      'REPLIT_DEPLOYMENT',
      'REPLIT_DOMAINS',
      'REPLIT_DEV_DOMAIN',
      'PORT',
      'ALLOW_SIGNUP',
      'STORAGE_DIR',
      'FFMPEG_PATH',
      'EMAIL_PROVIDER',
    ]) {
      delete process.env[key];
    }
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('resolves the public URL from APP_URL, then Replit, then localhost', () => {
    expect(appUrl()).toBe('http://localhost:5000');
    process.env.PORT = '3000';
    expect(appUrl()).toBe('http://localhost:3000');
    process.env.PORT = 'not-a-port';
    expect(appUrl()).toBe('http://localhost:5000');

    // The Replit workspace preview.
    process.env.REPLIT_DEV_DOMAIN = 'abc-00-xyz.spock.replit.dev';
    process.env.REPLIT_DOMAINS = 'abc-00-xyz.spock.replit.dev';
    expect(appUrl()).toBe('https://abc-00-xyz.spock.replit.dev');
    expect(isReplitPreview()).toBe(true);

    // A published deployment uses its first public domain.
    process.env.REPLIT_DEPLOYMENT = '1';
    process.env.REPLIT_DOMAINS = 'studio.replit.app, www.example.test';
    expect(appUrl()).toBe('https://studio.replit.app');
    expect(isReplitPreview()).toBe(false);
    expect(isProduction()).toBe(true);

    // APP_URL wins over everything; a trailing slash or a missing scheme is tidied up.
    process.env.APP_URL = 'https://studio.example.test/';
    expect(appUrl()).toBe('https://studio.example.test');
    process.env.APP_URL = 'studio.example.test';
    expect(appUrl()).toBe('https://studio.example.test');
    process.env.APP_URL = 'http://localhost:5000///';
    expect(appUrl()).toBe('http://localhost:5000');
  });

  it('reads flags, choices and defaults at call time', () => {
    expect(env.allowSignup).toBe(false);
    for (const yes of ['true', 'TRUE', '1', 'yes', 'on']) {
      process.env.ALLOW_SIGNUP = yes;
      expect(env.allowSignup).toBe(true);
    }
    for (const no of ['false', '0', '', 'maybe']) {
      process.env.ALLOW_SIGNUP = no;
      expect(env.allowSignup).toBe(false);
    }
    // The test setup turns these off; unset, they default to on.
    expect(env.runWorker).toBe(false);
    delete process.env.RUN_WORKER;
    delete process.env.SEED_DEMO;
    expect(env.runWorker).toBe(true);
    expect(env.seedDemo).toBe(true);

    expect(env.storageDriver).toBe('memory');
    process.env.STORAGE_DRIVER = 'S3';
    expect(env.storageDriver).toBeUndefined();
    expect(env.storageDir).toBe('.data/storage');
    expect(env.ffmpegPath).toBe('ffmpeg');
    expect(env.port).toBe(5000);
    expect(env.emailProvider).toBeUndefined();
    process.env.EMAIL_PROVIDER = 'Resend';
    expect(env.emailProvider).toBe('resend');
    // Credentials the test setup removes read as absent, never as empty strings.
    expect(env.stripeSecretKey).toBeUndefined();
    expect(env.uploadPostApiKey).toBeUndefined();
    expect(env.llmProvider).toBeUndefined();
    process.env.STRIPE_SECRET_KEY = '   ';
    expect(env.stripeSecretKey).toBeUndefined();
    expect(isProduction()).toBe(false);
  });
});
