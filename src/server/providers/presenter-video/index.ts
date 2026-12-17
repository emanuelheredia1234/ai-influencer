/**
 * Realistic AI presenter: the provider layer (presenter-video design §4, §7, §9, §11, §12).
 *
 * Provider choice is made per presenter identity, when the owner creates the realistic look:
 * `listPresenterVideoOptions` says which services this workspace can use (only those with a key;
 * the simulator when none has one; the simulator only in a demo workspace, which never resolves
 * a key). An approved identity is bound to its provider: `getPresenterVideoProvider` takes the
 * provider explicitly and blocks with `presenter_provider_unavailable` when its key is missing.
 * It never falls back to another service, because that would change the face.
 *
 * Speech: xAI speaks its own clips (preset voice). Higgsfield clips are driven by our approved
 * WAV, which needs xAI's TTS; without an xAI key Higgsfield presenter shots are silent and the
 * captions carry the words.
 */
import { maskSecret } from '@/lib/crypto';
import { BlockedError } from '@/lib/errors';
import type { Ctx } from '@/server/core';
import { resolveCredential, type ResolvedCredential } from '../credentials';
import type { ConnectionStatus } from '../types';
import { extraDownloadHosts } from './download';
import { createHiggsfieldPresenterProvider, HIGGSFIELD_DOWNLOAD_HOSTS, type HiggsfieldTestHooks } from './higgsfield';
import type { CostConversion } from './prices';
import { createPresenterSimulator, createSimulatedVoiceProvider } from './simulator';
import { PRESENTER_VIDEO_LABELS, type IdentityHandle, type IdentityVoice, type LivePresenterVideoProviderId, type PresenterVideoProvider, type PresenterVideoProviderId, type VoiceProvider } from './types';
import { createXaiPresenterProvider, createXaiVoiceProvider, XAI_DOWNLOAD_HOSTS } from './xai';

export * from './types';
export {
  buildIdempotencyKey,
  clipKey,
  defaultIdentityModels,
  generationDeadlineMs,
  isValidIdempotencyKey,
  pollDelayMs,
  preparedFromStored,
  providerClipSeconds,
  pseudonymousUser,
  requestHashOf,
  settingsHash,
  storedRequest,
  storedRequestSchema,
  type StoredRequest,
} from './identity';
export {
  DEFAULT_PRESENTER_PRICES,
  DEFAULT_RESERVE_MARGIN,
  FX_RESERVE_BUFFER,
  buildQuote,
  describeMeter,
  findPresenterPrice,
  loadPresenterPriceTable,
  loadReserveMargin,
  meterMicroUsd,
  microUsdToMinor,
  microUsdToUsdString,
  settleGeneration,
  ticksToMicroUsd,
  usdToMicroUsd,
  type CostBasis,
  type CostConversion,
  type PresenterPriceRow,
  type Settlement,
  type SettlementInput,
} from './prices';
export {
  ACTION_TEXT,
  CAMERA_TEXT,
  FRAMING_TEXT,
  PROMPT_TEMPLATE,
  PROMPT_TEMPLATE_VERSION,
  WAN_NEGATIVE_PROMPT,
  buildClipPrompt,
  buildKeyframeEditPrompt,
  buildPortraitPrompt,
  buildSheetBrief,
  buildSideViewPrompt,
  buildSilentMotionPrompt,
  buildSoulKeyframePrompt,
  buildWanClipPrompt,
  imageTags,
  promptSafe,
  ttsSafeText,
} from './prompt';
export {
  PRESENTER_GUARD_VERSION,
  assertAssembledPrompt,
  assertPresenterText,
  checkAssembledPrompt,
  checkPresenterText,
  type AssembledPromptOptions,
  type GuardCode,
  type GuardFinding,
  type GuardOptions,
  type GuardSubject,
} from './guard';
export { guardText, latinLookalikes, normalizePresenterText } from './normalize';
export { HIGGSFIELD_WEBHOOK_TOLERANCE_S, signHiggsfieldWebhook, verifyHiggsfieldWebhook, type HeaderSource, type HiggsfieldWebhookVerdict } from './webhook';
export { downloadOutput, expectedKinds, extraDownloadHosts, hostAllowed, inlineOutput, isHostRefusal, sniffOutput, type DownloadOptions, type DownloadTestHooks } from './download';
export { MAX_INPUT_BYTES, dataUri, verifyClipInputs, verifyMediaInput } from './inputs';
export { SIMULATED_MS_PER_CHAR, buildWav, isWav, padWav, parseWav, simulatedSpeechWav, type WavInfo } from './wav';
export { XAI_BASE_URL, XAI_DOWNLOAD_HOSTS, XAI_IMAGE_MODEL, XAI_TTS_MODEL, XAI_VIDEO_MODEL, classifyXaiSubmit, createXaiPresenterProvider, createXaiVoiceProvider, type XaiConfig } from './xai';
export {
  HIGGSFIELD_BASE_URL,
  HIGGSFIELD_DEFAULT_STYLE_ID,
  HIGGSFIELD_DOWNLOAD_HOSTS,
  HIGGSFIELD_EXPIRES_AFTER_S,
  HIGGSFIELD_MODELS,
  classifyHiggsfieldSubmit,
  createHiggsfieldPresenterProvider,
  readHiggsfieldUsage,
  type HiggsfieldConfig,
  type HiggsfieldTestHooks,
  type HiggsfieldUsage,
} from './higgsfield';
export {
  PRESENTER_SIMULATOR,
  SIMULATED_BANNER,
  SIMULATED_VOICES,
  SIMULATOR_MODELS,
  createPresenterSimulator,
  createSimulatedVoiceProvider,
  drawSimulatedStill,
  scriptPresenterSimulator,
  type PresenterSimulatorOptions,
} from './simulator';

/** Injection points for tests and scripts. Never wired to user input. */
export interface PresenterProviderOverrides {
  fetch?: typeof fetch;
  baseUrls?: Partial<Record<LivePresenterVideoProviderId, string>>;
  /** Units of the workspace currency per USD; defaults to the workspace setting. */
  usdRate?: number | null;
  testOnly?: HiggsfieldTestHooks;
  /** Simulator: return stills instead of encoding clips. */
  stillClips?: boolean;
}

/**
 * How USD bills convert into the workspace currency. A workspace not in USD needs the owner's
 * rate (`settings.presenterVideo.usdRate`, read defensively until that setting exists); without
 * it every quote is a `missing_quote` hold.
 */
export function costConversion(ctx: Ctx, usdRate?: number | null): CostConversion {
  const stored = (ctx.workspace.settings as unknown as { presenterVideo?: { usdRate?: unknown } }).presenterVideo?.usdRate;
  const fromSettings = typeof stored === 'number' && Number.isFinite(stored) && stored > 0 ? stored : null;
  return { currency: ctx.workspace.settings.currency, usdRate: usdRate ?? fromSettings };
}

async function liveKeys(ctx: Ctx): Promise<{ higgsfield: ResolvedCredential | null; xai: ResolvedCredential | null; webhook: ResolvedCredential | null }> {
  // A demo workspace never resolves a key (resolveCredential returns null there).
  if (ctx.workspace.isDemo) return { higgsfield: null, xai: null, webhook: null };
  const higgsfield = await resolveCredential(ctx, 'higgsfield');
  const xai = await resolveCredential(ctx, 'xai');
  const webhook = await resolveCredential(ctx, 'higgsfield_webhook');
  return { higgsfield, xai, webhook };
}

export interface PresenterProviderOption {
  id: PresenterVideoProviderId;
  label: string;
  /** Can be chosen for a new realistic look now. */
  available: boolean;
  /** One plain sentence for the "Make the look with" picker. */
  note: string;
  /** What this workspace's presenter shots do with this provider. */
  speech: 'lip_sync' | 'silent';
  simulated: boolean;
}

export interface PresenterVideoOptions {
  /** What to offer, in the workspace's default order (Higgsfield, then xAI; else the simulator). */
  choices: PresenterVideoProviderId[];
  defaultProvider: PresenterVideoProviderId;
  options: PresenterProviderOption[];
  /** Who can speak a presenter's lines in this workspace. */
  voice: 'xai' | 'simulator' | 'none';
  webhookSecretConfigured: boolean;
}

/** The services a new realistic look can be made with in this workspace. No network call. */
export async function listPresenterVideoOptions(ctx: Ctx): Promise<PresenterVideoOptions> {
  const keys = await liveKeys(ctx);
  const demo = ctx.workspace.isDemo;
  const anyLive = Boolean(keys.higgsfield || keys.xai);
  const options: PresenterProviderOption[] = [
    {
      id: 'higgsfield',
      label: PRESENTER_VIDEO_LABELS.higgsfield,
      available: Boolean(keys.higgsfield),
      speech: keys.xai ? 'lip_sync' : 'silent',
      simulated: false,
      note: demo
        ? 'The sample workspace uses the simulator only.'
        : !keys.higgsfield
          ? 'Add a Higgsfield API key (key ID:secret) on Settings → Connections to use it.'
          : keys.xai
            ? 'A trained look; talking shots follow the approved line, spoken in an xAI preset voice.'
            : 'No xAI key: Higgsfield presenter shots are silent and the captions carry the words.',
    },
    {
      id: 'xai',
      label: PRESENTER_VIDEO_LABELS.xai,
      available: Boolean(keys.xai),
      speech: 'lip_sync',
      simulated: false,
      note: demo
        ? 'The sample workspace uses the simulator only.'
        : keys.xai
          ? 'Stills, talking clips with lip sync and the voice, all from one xAI key.'
          : 'Add an xAI API key on Settings → Connections to use it.',
    },
    {
      id: 'simulator',
      label: PRESENTER_VIDEO_LABELS.simulator,
      available: !anyLive,
      speech: 'lip_sync',
      simulated: true,
      note: anyLive ? 'Not offered while a Higgsfield or xAI key is set.' : 'A plainly simulated presenter for trying the flow. It can never be published.',
    },
  ];
  const choices = options.filter((o) => o.available).map((o) => o.id);
  return {
    choices,
    defaultProvider: choices[0] ?? 'simulator',
    options,
    voice: keys.xai ? 'xai' : anyLive ? 'none' : 'simulator',
    webhookSecretConfigured: Boolean(keys.webhook),
  };
}

/**
 * The adapter for an identity's provider. Throws BlockedError('presenter_provider_unavailable')
 * when that provider cannot be used here (no key, or a demo workspace). Never substitutes.
 */
export async function getPresenterVideoProvider(ctx: Ctx, providerId: PresenterVideoProviderId, overrides: PresenterProviderOverrides = {}): Promise<PresenterVideoProvider> {
  const cost = costConversion(ctx, overrides.usdRate);
  if (providerId === 'simulator') return createPresenterSimulator(ctx, { cost, stillClips: overrides.stillClips });
  const label = PRESENTER_VIDEO_LABELS[providerId];
  if (ctx.workspace.isDemo) {
    throw new BlockedError('presenter_provider_unavailable', 'The sample workspace makes simulated presenter clips only.', { provider: providerId });
  }
  const key = await resolveCredential(ctx, providerId);
  if (!key) {
    throw new BlockedError(
      'presenter_provider_unavailable',
      `This presenter's look was made with ${label}, and no ${label} API key is set. Add the key on Settings → Connections. The look is never switched to another service, because that would change the face.`,
      { provider: providerId },
    );
  }
  if (providerId === 'xai') {
    return createXaiPresenterProvider({
      apiKey: key.secret,
      now: ctx.now,
      cost,
      fetch: overrides.fetch,
      baseUrl: overrides.baseUrls?.xai,
      downloadHosts: [...XAI_DOWNLOAD_HOSTS, ...extraDownloadHosts(process.env.XAI_OUTPUT_HOSTS)],
      testOnly: overrides.testOnly,
    });
  }
  // Higgsfield's output host is not documented (§16): the owner can add hosts without a deploy.
  return createHiggsfieldPresenterProvider({
    apiKey: key.secret,
    now: ctx.now,
    cost,
    fetch: overrides.fetch,
    baseUrl: overrides.baseUrls?.higgsfield,
    downloadHosts: [...HIGGSFIELD_DOWNLOAD_HOSTS, ...extraDownloadHosts(process.env.HIGGSFIELD_OUTPUT_HOSTS)],
    testOnly: overrides.testOnly,
  });
}

/** The adapter bound to an approved identity. */
export function getProviderForIdentity(ctx: Ctx, identity: Pick<IdentityHandle, 'provider'>, overrides: PresenterProviderOverrides = {}): Promise<PresenterVideoProvider> {
  return getPresenterVideoProvider(ctx, identity.provider, overrides);
}

/**
 * Who speaks: `xai` (TTS in the preset voice) or the simulator. Throws
 * BlockedError('presenter_voice_unavailable') when xAI is asked for without a key, or in a demo
 * workspace. A voice is never replaced silently.
 */
export async function getPresenterVoiceProvider(ctx: Ctx, provider: 'xai' | 'simulator', overrides: PresenterProviderOverrides = {}): Promise<VoiceProvider> {
  const cost = costConversion(ctx, overrides.usdRate);
  if (provider === 'simulator') return createSimulatedVoiceProvider({ cost });
  if (ctx.workspace.isDemo) throw new BlockedError('presenter_voice_unavailable', 'The sample workspace uses the simulated voice only.', { provider });
  const key = await resolveCredential(ctx, 'xai');
  if (!key) {
    throw new BlockedError(
      'presenter_voice_unavailable',
      'This presenter speaks with an xAI voice and no xAI API key is set. Add it on Settings → Connections. The voice is never replaced silently.',
      { provider },
    );
  }
  return createXaiVoiceProvider({ apiKey: key.secret, now: ctx.now, cost, fetch: overrides.fetch, baseUrl: overrides.baseUrls?.xai });
}

/** The voice of an identity, or null for a captions-only presenter. */
export async function voiceProviderForIdentity(ctx: Ctx, voice: IdentityVoice, overrides: PresenterProviderOverrides = {}): Promise<VoiceProvider | null> {
  if (voice.kind === 'none') return null;
  return getPresenterVoiceProvider(ctx, voice.provider, overrides);
}

/** The workspace's Higgsfield `whsec_` secret for the webhook route, or null (unsigned hints). */
export async function higgsfieldWebhookSecret(ctx: Ctx): Promise<string | null> {
  if (ctx.workspace.isDemo) return null;
  return (await resolveCredential(ctx, 'higgsfield_webhook'))?.secret ?? null;
}

/** Status line for Settings → Connections. No network call. */
export async function describePresenterVideoConnection(ctx: Ctx): Promise<ConnectionStatus> {
  if (ctx.workspace.isDemo) {
    return {
      key: 'presenter_video',
      label: 'Presenter simulator',
      mode: 'simulated',
      source: 'none',
      detail: 'The sample workspace makes simulated AI presenter looks and clips. They are marked as simulated and can never be published.',
    };
  }
  const keys = await liveKeys(ctx);
  if (!keys.higgsfield && !keys.xai) {
    return {
      key: 'presenter_video',
      label: 'Presenter simulator',
      mode: 'simulated',
      source: 'none',
      detail: 'No Higgsfield or xAI key is set, so realistic presenter looks and clips are simulated and cannot be published.',
      action: 'Add a Higgsfield API key (key ID:secret) or an xAI API key to make a realistic presenter. Both are paid APIs billed by those services, separately from any website plan.',
    };
  }
  const main = (keys.higgsfield ?? keys.xai)!;
  const parts: string[] = [];
  if (keys.higgsfield && keys.xai) parts.push('New presenter looks default to Higgsfield; Grok (xAI) is also available, and xAI speaks Higgsfield presenter lines in its preset voice.');
  else if (keys.higgsfield) parts.push('New presenter looks are made with Higgsfield. Without an xAI key, Higgsfield presenter shots are silent and the captions carry the words.');
  else parts.push('New presenter looks are made with Grok (xAI): stills, talking clips and the voice.');
  if (keys.higgsfield) {
    parts.push(keys.webhook ? 'Higgsfield completion notices are verified with the webhook signing secret.' : 'Higgsfield webhook secret missing: the app polls for results (polling only).');
  }
  parts.push('Each clip is quoted and reserved before it is paid for.');
  const action = keys.higgsfield && !keys.webhook
    ? 'Add the Higgsfield webhook signing secret (whsec_…) to receive signed completion notices; until then the app polls.'
    : keys.higgsfield && !keys.xai
      ? 'Add an xAI API key so Higgsfield presenter shots can speak.'
      : undefined;
  return {
    key: 'presenter_video',
    label: keys.higgsfield && keys.xai ? 'Higgsfield + xAI' : keys.higgsfield ? 'Higgsfield' : 'Grok (xAI)',
    mode: 'live',
    source: main.source,
    masked: maskSecret(main.secret),
    detail: parts.join(' '),
    ...(action ? { action } : {}),
  };
}
