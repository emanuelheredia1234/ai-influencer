/**
 * Identity consistency and request bookkeeping (presenter-video design §6.4, §8): the settings
 * hash that binds a clip to the approved identity, the clip key that lets a later render reuse
 * a finished clip, idempotency keys, the provider's clip length, and polling cadence.
 * Pure functions: no I/O, no clock.
 */
import { z } from 'zod';
import { sha256Hex } from '@/lib/crypto';
import { contentHash } from '@/lib/hash';
import { ValidationError } from '@/lib/errors';
import {
  GENERATION_OP_TYPES,
  PRESENTER_VIDEO_PROVIDER_IDS,
  type ClipSpec,
  type GenerationOpType,
  type IdentityHandle,
  type PreparedRequest,
  type PresenterVideoProviderId,
  type Speech,
} from './types';

/**
 * Everything that decides how the presenter looks and sounds. Two clips made under the same
 * settings hash come from the same approved identity (models, references, keyframes, voice,
 * seed, style, prompt template).
 */
export function settingsHash(identity: IdentityHandle): string {
  return contentHash({
    v: 1,
    provider: identity.provider,
    models: identity.models,
    identity: identity.identity,
    references: identity.references.map((r) => [r.role, r.sha256]),
    keyframes: Object.fromEntries(Object.entries(identity.keyframes).flatMap(([framing, ref]) => (ref ? [[framing, ref.sha256]] : []))),
    voice: identity.voice,
    seed: identity.seed ?? null,
    appearance: identity.appearance,
    styleLine: identity.styleLine,
    negativePrompt: identity.negativePrompt ?? null,
    promptTemplate: identity.promptTemplate,
    resolution: identity.resolution,
    aspectRatio: identity.aspectRatio,
  });
}

/**
 * Seconds of footage the provider generates for a scene. The compositor uses the first
 * `durationMs` of the clip.
 * - xAI and the simulator: whole seconds, 1–15.
 * - Higgsfield lip sync (Wan 2.6): 5, 10 or 15, the smallest that covers the scene.
 * - Higgsfield silent (Kling 3.0 Pro): whole seconds, 3–15.
 */
export function providerClipSeconds(provider: PresenterVideoProviderId, speech: Speech, durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) throw new ValidationError('A clip needs a positive duration.');
  const seconds = Math.ceil(durationMs / 1000 - 1e-9);
  if (provider === 'higgsfield') {
    if (speech === 'lip_sync') {
      const allowed = [5, 10, 15].find((s) => s >= seconds);
      if (allowed === undefined) throw new ValidationError('Higgsfield talking clips are at most 15 seconds.');
      return allowed;
    }
    return Math.min(15, Math.max(3, seconds));
  }
  return Math.min(15, Math.max(1, seconds));
}

/**
 * The output a clip request makes. A succeeded generation with the same key is reused at no
 * cost by a later render of the same approved revision. A silent shot's line is only its caption,
 * drawn locally and never in the request, so it is not part of the key: changing a silent shot's
 * caption reuses its clip.
 */
export function clipKey(identity: IdentityHandle, clip: Pick<ClipSpec, 'line' | 'speech' | 'framing' | 'camera' | 'action' | 'durationMs'> & { voiceLine?: { sha256: string } }): string {
  return contentHash({
    settingsHash: settingsHash(identity),
    line: clip.speech === 'silent' ? null : clip.line.trim(),
    speech: clip.speech,
    framing: clip.framing,
    camera: clip.camera,
    action: clip.action,
    durationS: providerClipSeconds(identity.provider, clip.speech, clip.durationMs),
    voiceLineSha256: clip.voiceLine?.sha256 ?? null,
  });
}

const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;

/** 1–255 visible ASCII characters, no whitespace (Higgsfield's rule; ours everywhere). */
export function isValidIdempotencyKey(key: string): boolean {
  return IDEMPOTENCY_KEY.test(key);
}

const OP_CODE: Record<GenerationOpType | 'voice_line', string> = {
  portrait_candidates: 'pc',
  identity_sheet: 'sheet',
  portrait_set: 'ps',
  reference_view: 'rv',
  identity_training: 'train',
  clip: 'clip',
  voice_line: 'vl',
};

/**
 * `ais.<ws8>.<op>.<outputKey12>.<attempt>`: written ahead before the request is sent, unique
 * per (workspace, output, attempt). A new attempt is a new key; the same attempt always sends
 * the same key and the same body. At most 80 characters.
 */
export function buildIdempotencyKey(input: { workspaceId: string; op: GenerationOpType | 'voice_line'; outputKey: string; attemptNo: number }): string {
  if (!Number.isSafeInteger(input.attemptNo) || input.attemptNo < 1 || input.attemptNo > 9_999) {
    throw new ValidationError('The attempt number must be a whole number from 1 to 9999.');
  }
  if (!input.outputKey) throw new ValidationError('An output key is required.');
  const ws8 = sha256Hex(`ws:${input.workspaceId}`).slice(0, 8);
  const out12 = sha256Hex(`out:${input.outputKey}`).slice(0, 12);
  return `ais.${ws8}.${OP_CODE[input.op]}.${out12}.${input.attemptNo}`;
}

/** The `user` sent to providers that ask for one: stable per workspace, reveals nothing. */
export function pseudonymousUser(workspaceId: string): string {
  return `ais-${sha256Hex(`presenter-user:${workspaceId}`).slice(0, 16)}`;
}

/** Default model names a new identity pins, per provider. */
export function defaultIdentityModels(provider: PresenterVideoProviderId): IdentityHandle['models'] {
  if (provider === 'xai') return { image: 'grok-imagine-image-2.0', video: 'grok-imagine-video-1.5-2026-05-30', tts: 'xai-tts' };
  if (provider === 'higgsfield') {
    return { image: 'higgsfield-ai/soul/v2/standard', video: 'wan/v2.6/image-to-video', videoSilent: 'kling-video/v3.0/pro/image-to-video', tts: 'xai-tts' };
  }
  return { image: 'sim-image-1', video: 'sim-video-1', tts: 'sim-tts-1' };
}

/* ───────────── polling cadence ───────────── */

/** Deterministic jitter in [0, 1) from the request id and the attempt. */
function jitter(seed: string, attempt: number): number {
  return parseInt(sha256Hex(`${seed}:${attempt}`).slice(0, 8), 16) / 0x1_0000_0000;
}

/**
 * Delay before poll number `attempt` (1 = the first poll after acceptance):
 * Higgsfield 2 s × 1.5 up to 10 s; xAI 5 s up to 15 s; Soul ID training 30 s; simulator 1 s.
 * Up to 20 % jitter so a batch of clips does not poll in lockstep.
 */
export function pollDelayMs(provider: PresenterVideoProviderId, op: GenerationOpType, attempt: number, seed = ''): number {
  const n = Math.max(1, Math.floor(attempt));
  let ms: number;
  if (provider === 'simulator') ms = 1_000;
  else if (op === 'identity_training') ms = 30_000;
  else if (provider === 'higgsfield') ms = Math.min(10_000, 2_000 * 1.5 ** (n - 1));
  else ms = Math.min(15_000, 5_000 + 2_500 * (n - 1));
  return Math.round(ms * (1 + 0.2 * jitter(seed, n)));
}

/** After this long without a terminal status the generation is `unknown` (never resent). */
export function generationDeadlineMs(op: GenerationOpType): number {
  if (op === 'identity_training') return 90 * 60_000;
  if (op === 'clip') return 30 * 60_000;
  return 15 * 60_000;
}

/* ───────────── stored requests ───────────── */

/** What `presenter_generations.requestBody` holds: never inline media, never a secret. */
export const storedRequestSchema = z.object({
  v: z.literal(1),
  provider: z.enum(PRESENTER_VIDEO_PROVIDER_IDS),
  op: z.enum(GENERATION_OP_TYPES),
  path: z.string().regex(/^\/[A-Za-z0-9._/-]{1,200}$/),
  query: z.record(z.string(), z.string()),
  record: z.record(z.string(), z.unknown()),
  requestHash: z.string().regex(/^[0-9a-f]{64}$/),
  resendable: z.boolean(),
  meter: z.object({ unit: z.enum(['second', 'image', 'request', 'char']), quantity: z.number().nonnegative(), model: z.string(), variant: z.string().optional() }),
  prompt: z.string().optional(),
});
export type StoredRequest = z.infer<typeof storedRequestSchema>;

export function storedRequest(prepared: PreparedRequest): StoredRequest {
  const { body: _body, ...rest } = prepared;
  return storedRequestSchema.parse(rest);
}

/**
 * Rebuild a request from the stored record, to send it again with the same idempotency key.
 * Refused when the original body carried inline media (xAI): such a request is never resent.
 */
export function preparedFromStored(raw: unknown): PreparedRequest {
  const stored = storedRequestSchema.parse(raw);
  if (!stored.resendable) {
    throw new ValidationError('This request carried inline media and is never sent again. Prepare a new attempt instead.');
  }
  return { ...stored, body: stored.record };
}

/** sha256 of what identifies a request: path, query and the stored body. */
export function requestHashOf(path: string, query: Record<string, string>, record: Record<string, unknown>): string {
  return contentHash({ path, query, record });
}
