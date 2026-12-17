/**
 * Provider choice per identity and the connection status (presenter-video design §4.2, product
 * decisions): only services with a key are offered, the simulator when none has one and always
 * (only) in a demo workspace, which never resolves a key; Higgsfield is the default when both
 * keys exist; an identity's provider is never swapped silently.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BlockedError } from '@/lib/errors';
import { CREDENTIAL_PROVIDERS, resolveCredential, saveCredential } from '@/server/providers/credentials';
import {
  costConversion,
  describePresenterVideoConnection,
  getPresenterVideoProvider,
  getPresenterVoiceProvider,
  getProviderForIdentity,
  higgsfieldWebhookSecret,
  listPresenterVideoOptions,
  voiceProviderForIdentity,
} from '@/server/providers/presenter-video';
import { useTestDb as attachTestDb } from '../../helpers/db';
import { createTestWorkspace } from '../../helpers/factories';
import { identityFixture } from './fake-server';

// One database for this file: PGlite, or Postgres when TEST_DATABASE_URL is set.
attachTestDb({ postgres: true });

const ENV = ['XAI_API_KEY', 'HIGGSFIELD_API_KEY', 'HIGGSFIELD_WEBHOOK_SECRET'] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const XAI_KEY = 'xai-0123456789abcdef0123';
const HF_KEY = '0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f:hf_secret_value_123';
const WHSEC = `whsec_${Buffer.from('higgsfield-test-signing-key-32by').toString('base64')}`;

async function blocked(promise: Promise<unknown>): Promise<BlockedError> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(BlockedError);
  return error as BlockedError;
}

describe('credentials', () => {
  it('knows the three new keys and where they come from in the environment', () => {
    expect(CREDENTIAL_PROVIDERS.xai).toEqual({ env: 'XAI_API_KEY', label: 'xAI API key' });
    expect(CREDENTIAL_PROVIDERS.higgsfield).toEqual({ env: 'HIGGSFIELD_API_KEY', label: 'Higgsfield API key (key ID:secret)' });
    expect(CREDENTIAL_PROVIDERS.higgsfield_webhook.env).toBe('HIGGSFIELD_WEBHOOK_SECRET');
  });
});

describe('a demo workspace', () => {
  it('offers the simulator only and never resolves a key, even with deployment keys set', async () => {
    process.env.XAI_API_KEY = XAI_KEY;
    process.env.HIGGSFIELD_API_KEY = HF_KEY;
    const { ctx } = await createTestWorkspace({ isDemo: true });
    expect(await resolveCredential(ctx, 'xai')).toBeNull();
    expect(await resolveCredential(ctx, 'higgsfield')).toBeNull();
    const options = await listPresenterVideoOptions(ctx);
    expect(options).toMatchObject({ choices: ['simulator'], defaultProvider: 'simulator', voice: 'simulator', webhookSecretConfigured: false });
    expect((await getPresenterVideoProvider(ctx, 'simulator')).simulated).toBe(true);
    expect((await blocked(getPresenterVideoProvider(ctx, 'xai'))).code).toBe('presenter_provider_unavailable');
    expect((await blocked(getPresenterVideoProvider(ctx, 'higgsfield'))).code).toBe('presenter_provider_unavailable');
    expect((await blocked(getPresenterVoiceProvider(ctx, 'xai'))).code).toBe('presenter_voice_unavailable');
    expect((await getPresenterVoiceProvider(ctx, 'simulator')).simulated).toBe(true);
    expect(await higgsfieldWebhookSecret(ctx)).toBeNull();
    expect(await describePresenterVideoConnection(ctx)).toMatchObject({ mode: 'simulated', source: 'none' });
  });
});

describe('a real workspace', () => {
  it('without keys offers the simulator and says how to get a realistic presenter', async () => {
    const { ctx } = await createTestWorkspace();
    const options = await listPresenterVideoOptions(ctx);
    expect(options.choices).toEqual(['simulator']);
    expect(options.options.find((o) => o.id === 'higgsfield')).toMatchObject({ available: false });
    const status = await describePresenterVideoConnection(ctx);
    expect(status).toMatchObject({ key: 'presenter_video', mode: 'simulated' });
    expect(status.action).toMatch(/Higgsfield API key .* or an xAI API key/);
  });

  it('with an xAI key offers xAI only; a Higgsfield identity is blocked, never switched', async () => {
    process.env.XAI_API_KEY = XAI_KEY;
    const { ctx } = await createTestWorkspace();
    const options = await listPresenterVideoOptions(ctx);
    expect(options).toMatchObject({ choices: ['xai'], defaultProvider: 'xai', voice: 'xai' });
    expect((await getPresenterVideoProvider(ctx, 'xai')).id).toBe('xai');
    const higgs = await identityFixture('higgsfield');
    const error = await blocked(getProviderForIdentity(ctx, higgs.identity));
    expect(error.code).toBe('presenter_provider_unavailable');
    expect(error.message).toMatch(/made with Higgsfield.*never switched/);
    expect(await describePresenterVideoConnection(ctx)).toMatchObject({ mode: 'live', label: 'Grok (xAI)', source: 'environment' });
    expect((await getPresenterVoiceProvider(ctx, 'xai')).id).toBe('xai_tts');
  });

  it('with a Higgsfield key only: Higgsfield shots are silent, and the webhook secret is missing (polling only)', async () => {
    const { ctx } = await createTestWorkspace();
    await saveCredential(ctx, 'higgsfield', HF_KEY);
    const options = await listPresenterVideoOptions(ctx);
    expect(options).toMatchObject({ choices: ['higgsfield'], defaultProvider: 'higgsfield', voice: 'none' });
    const higgs = options.options.find((o) => o.id === 'higgsfield')!;
    expect(higgs).toMatchObject({ available: true, speech: 'silent' });
    expect(higgs.note).toMatch(/silent and the captions carry the words/);
    const status = await describePresenterVideoConnection(ctx);
    expect(status).toMatchObject({ mode: 'live', label: 'Higgsfield', source: 'workspace' });
    expect(status.detail).toMatch(/polling only/);
    expect(status.masked).not.toContain('hf_secret_value');
    expect((await blocked(getPresenterVoiceProvider(ctx, 'xai'))).code).toBe('presenter_voice_unavailable');
    const fx = await identityFixture('higgsfield');
    await expect(voiceProviderForIdentity(ctx, fx.identity.voice)).rejects.toBeInstanceOf(BlockedError);
    expect(await voiceProviderForIdentity(ctx, { kind: 'none' })).toBeNull();
  });

  it('with both keys Higgsfield is the default and xAI speaks; the webhook secret turns on signed notices', async () => {
    process.env.XAI_API_KEY = XAI_KEY;
    const { ctx } = await createTestWorkspace();
    await saveCredential(ctx, 'higgsfield', HF_KEY);
    const options = await listPresenterVideoOptions(ctx);
    expect(options).toMatchObject({ choices: ['higgsfield', 'xai'], defaultProvider: 'higgsfield', voice: 'xai' });
    expect(options.options.find((o) => o.id === 'higgsfield')).toMatchObject({ speech: 'lip_sync' });
    expect(options.options.find((o) => o.id === 'simulator')).toMatchObject({ available: false });
    expect((await getPresenterVideoProvider(ctx, 'higgsfield')).id).toBe('higgsfield');
    await saveCredential(ctx, 'higgsfield_webhook', WHSEC);
    expect(await higgsfieldWebhookSecret(ctx)).toBe(WHSEC);
    const status = await describePresenterVideoConnection(ctx);
    expect(status).toMatchObject({ mode: 'live', label: 'Higgsfield + xAI' });
    expect(status.detail).toMatch(/verified with the webhook signing secret/);
    expect(status.action).toBeUndefined();
    expect((await listPresenterVideoOptions(ctx)).webhookSecretConfigured).toBe(true);
  });

  it('a workspace in another currency needs the owner’s dollar rate before anything is quoted', async () => {
    process.env.XAI_API_KEY = XAI_KEY;
    const { ctx } = await createTestWorkspace({ settings: { currency: 'EUR' } });
    expect(costConversion(ctx)).toEqual({ currency: 'EUR', usdRate: null });
    const fx = await identityFixture('xai');
    const op = {
      type: 'clip' as const,
      identity: fx.identity,
      clip: { sceneId: 'hook', line: 'Hi.', speech: 'lip_sync' as const, framing: 'close_up' as const, camera: 'static' as const, action: 'nods' as const, durationMs: 3_000 },
      inputs: { keyframe: fx.closeUp, references: [fx.front, fx.side] },
    };
    await expect((await getPresenterVideoProvider(ctx, 'xai')).quote(op)).rejects.toMatchObject({ code: 'missing_quote' });
    expect(await (await getPresenterVideoProvider(ctx, 'xai', { usdRate: 0.9 })).quote(op)).toMatchObject({ currency: 'EUR' });
  });
});
