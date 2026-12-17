/**
 * Higgsfield API adapter (presenter-video design §7.2): plain `fetch`, never the SDKs (they send
 * no Idempotency-Key, retry POSTs, cap polling at 5 minutes and ignore `canceled`).
 * `Authorization: Key KEY_ID:KEY_SECRET`. A website plan does not fund the API: it has its own
 * prepaid balance.
 *
 * - Identity: AI Influencer character sheets (never an identity photo), Soul 2 portraits and
 *   keyframes (every field sent explicitly: docs and console defaults differ), Soul ID training.
 * - Talking clips: Wan 2.6 image-to-video driven by our approved WAV (so the words are exactly
 *   the approved line). Silent shots: Kling 3.0 Pro with sound off.
 * - Inputs must be public URLs: `prepare` uploads them (presigned PUT, no Higgsfield credentials
 *   on the PUT, deleted by Higgsfield within 7 days), so the stored request can be sent again
 *   byte for byte.
 * - Every generation POST carries `Idempotency-Key`, `Hf-Expires-After` and, when the workspace
 *   has a webhook route, `?hf_webhook=`. A timeout or 5xx is resent safely with the same key.
 *   Soul ID training may not honour the key, so an unknown outcome there is reconciled by the
 *   reference's unique name instead of being resent.
 * - Quotes come from the free `/estimate`; Higgsfield charges that fixed rate and nothing for
 *   failed, moderated (`nsfw`) or cancelled requests.
 */
import { z } from 'zod';
import { canonicalJson } from '@/lib/hash';
import { sha256Hex } from '@/lib/crypto';
import { BlockedError, ValidationError } from '@/lib/errors';
import { sanitizeCode, sanitizeMessage } from '../publishing/sanitize';
import { downloadOutput, expectedKinds, inlineOutput, type DownloadTestHooks } from './download';
import { assertAssembledPrompt } from './guard';
import { deadline, httpsUrlOrNull, isAbortLike, provedNotSent, providerCode, providerMessage, publicHttpsUrlOrNull, readAnswer, readFailure, retryAfterMs, safeRequestId, type HttpAnswer } from './http';
import { isValidIdempotencyKey, providerClipSeconds, requestHashOf } from './identity';
import { hasMediaMarker, verifyClipInputs, verifyMediaInput } from './inputs';
import { buildQuote, describeMeter, loadPresenterPriceTable, meterMicroUsd, usdToMicroUsd, type CostConversion, type PresenterPriceRow } from './prices';
import { buildSilentMotionPrompt, buildWanClipPrompt, WAN_NEGATIVE_PROMPT } from './prompt';
import {
  PRESENTER_VIDEO_LABELS,
  PresenterVideoError,
  generationOpSchema,
  testHooksAllowed,
  type GenerationOp,
  type MediaInput,
  type Meter,
  type PollOutcome,
  type PollOutput,
  type PreparedRequest,
  type PresenterVideoProvider,
  type Quote,
  type SubmitOutcome,
} from './types';
import { padWav, parseWav } from './wav';
import { verifyHiggsfieldWebhook } from './webhook';

export const HIGGSFIELD_BASE_URL = 'https://api.higgsfield.ai';
export const HIGGSFIELD_MODELS = {
  sheet: 'higgsfield/ai-influencer',
  image: 'higgsfield-ai/soul/v2/standard',
  imageToImage: 'higgsfield-ai/soul/v2/image-to-image',
  training: 'soul-id',
  video: 'wan/v2.6/image-to-video',
  videoSilent: 'kling-video/v3.0/pro/image-to-video',
} as const;
/** Soul 2's documented default style, sent explicitly. */
export const HIGGSFIELD_DEFAULT_STYLE_ID = '3db34ab5-3439-4317-9e03-08dc30852e69';
/**
 * Output hosts. Generations seen on Higgsfield's own pages come from cdn.higgsfield.ai and one
 * CloudFront distribution; the API's output host is not documented (open question §16), so the
 * list is configurable and a refused host is reported, never fetched.
 */
export const HIGGSFIELD_DOWNLOAD_HOSTS: readonly string[] = ['cdn.higgsfield.ai', '*.higgsfield.ai', 'd28lhcrx5qdowv.cloudfront.net'];
export const HIGGSFIELD_EXPIRES_AFTER_S = 86_400;
/** Wan 2.6 takes 3–30 s of driving audio; shorter lines are padded with silence. */
const WAN_MIN_AUDIO_MS = 3_000;
const WAN_MAX_AUDIO_MS = 30_000;

export interface HiggsfieldTestHooks extends DownloadTestHooks {
  /** Let `prepare` PUT to, and read public URLs from, the local fake server over http. */
  allowHttpUploads?: boolean;
}

export interface HiggsfieldConfig {
  /** `KEY_ID:KEY_SECRET` as the console shows it. */
  apiKey: string;
  now: () => Date;
  cost: CostConversion;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Reads, estimates, cancel and delete. Default 30 s. */
  timeoutMs?: number;
  /** Paid POSTs. Default 60 s. */
  submitTimeoutMs?: number;
  /** Presigned uploads. Default 120 s. */
  uploadTimeoutMs?: number;
  downloadTimeoutMs?: number;
  downloadHosts?: readonly string[];
  maxVideoBytes?: number;
  maxImageBytes?: number;
  /** `Hf-Expires-After` (3600 s up to the account's retention). Default 86,400. */
  expiresAfterSeconds?: number;
  prices?: readonly PresenterPriceRow[];
  testOnly?: HiggsfieldTestHooks;
}

const acceptedSchema = z.looseObject({
  request_id: z.string(),
  status: z.string().optional(),
  status_url: z.string().optional(),
  cancel_url: z.string().optional(),
  expires_after: z.number().optional(),
});
const referenceSchema = z.looseObject({
  id: z.string(),
  name: z.string().optional(),
  status: z.string().optional(),
  thumbnail_url: z.string().nullable().optional(),
  fail_reason: z.unknown().optional(),
});
const media = z.looseObject({ url: z.string() });
const statusSchema = z.looseObject({
  status: z.string(),
  request_id: z.string().optional(),
  error: z.unknown().optional(),
  images: z.array(media).nullable().optional(),
  video: media.nullable().optional(),
  audio: media.nullable().optional(),
  audios: z.array(media).nullable().optional(),
  expires_at: z.string().nullable().optional(),
});
const uploadSchema = z.looseObject({ public_url: z.string(), upload_url: z.string(), upload_headers: z.record(z.string(), z.unknown()).nullable().optional() });
const estimateSchema = z.looseObject({ usd: z.union([z.string(), z.number()]) });
const listSchema = z.looseObject({ items: z.array(referenceSchema).default([]), total_pages: z.number().optional() });

function correlationOf(headers: Headers): string | undefined {
  return sanitizeCode(headers.get('x-correlation-id'));
}

/** Seed for Soul 2 when the operation has none: fixed per prompt (1–1,000,000). */
function derivedSeed(text: string): number {
  return 1 + (parseInt(sha256Hex(`seed:${text}`).slice(0, 8), 16) % 1_000_000);
}

/** What a paid POST's answer means (errors page: 423, 429, 503 create nothing). */
export function classifyHiggsfieldSubmit(answer: HttpAnswer, now: Date, opts: { training: boolean }): SubmitOutcome {
  const { status, body, headers } = answer;
  const correlationId = correlationOf(headers);
  const said = providerMessage(body);
  const code = providerCode(body);
  const resendSafe = !opts.training;
  const lost = (why: string): SubmitOutcome => ({
    kind: 'unknown',
    resendSafe,
    message: resendSafe ? `${why} Sending it again with the same key is safe.` : `${why} Look the reference up by its name before doing anything else.`,
  });
  if (status >= 200 && status < 300) {
    if (opts.training) {
      const parsed = referenceSchema.safeParse(body);
      const id = parsed.success ? safeRequestId(parsed.data.id) : null;
      return id ? { kind: 'accepted', providerRequestId: id, meta: { kind: 'custom_reference', status: sanitizeCode(parsed.data?.status) ?? null, correlationId: correlationId ?? null } } : lost('Higgsfield accepted the training but its answer could not be read.');
    }
    const parsed = acceptedSchema.safeParse(body);
    const id = parsed.success ? safeRequestId(parsed.data.request_id) : null;
    if (!id || !parsed.success) return lost('Higgsfield accepted the request but its answer could not be read.');
    return {
      kind: 'accepted',
      providerRequestId: id,
      meta: { status: sanitizeCode(parsed.data.status) ?? null, expiresAfter: parsed.data.expires_after ?? null, correlationId: correlationId ?? null },
    };
  }
  const reject = (retryable: boolean, rejectCode: string, message: string, retryAfter?: number): SubmitOutcome => ({
    kind: 'rejected',
    retryable,
    code: rejectCode,
    message: said ? `${message} Higgsfield said: ${said}` : message,
    httpStatus: status,
    ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
  });
  if (status >= 300 && status < 400) return reject(false, 'redirected', `Higgsfield answered with a redirect (HTTP ${status}) instead of taking the request; it was not followed, so the key went nowhere else.`);
  if (status === 429) return reject(true, code ?? (opts.training ? 'training_limit' : 'rate_limited'), 'Higgsfield is busy (queue full or a limit reached). Nothing was created or charged.', retryAfterMs(headers, body, now));
  if (status === 423) return reject(true, 'model_blocked', 'The Higgsfield model is temporarily blocked. Nothing was created.');
  if (status === 503) return reject(true, code ?? 'unavailable', 'Higgsfield is not accepting this model right now. Nothing was created.');
  if (status === 401) return reject(false, 'auth', 'Higgsfield rejected the API key.');
  if (status === 403) return reject(false, code ?? 'insufficient_balance', 'Higgsfield refused the request: the API balance is used up, or the key expired or was disabled.');
  if (status === 404) return reject(false, 'not_found', 'Higgsfield does not offer this model to this account.');
  // "Idempotency-Key was already used with different request parameters": a request rejected
  // before acceptance does not consume a key, so one with this key was ACCEPTED earlier and may
  // be running and billed. Never a final refusal, never a reason to mint a new key (§6.4).
  if (status === 422 && said && /idempotency/i.test(said)) {
    return {
      kind: 'unknown',
      resendSafe: false,
      code: 'idempotency_mismatch',
      message: `Higgsfield says a request with this Idempotency-Key was already accepted with other parameters, so it may be running and billed. It is never sent again; the owner checks the Higgsfield console.${correlationId ? ` Correlation id ${correlationId}.` : ''}`,
    };
  }
  if (status === 422) return reject(false, 'invalid_request', 'Higgsfield refused the request as invalid.');
  if (status >= 400 && status < 500) return reject(false, 'invalid_request', `Higgsfield refused the request (HTTP ${status}).`);
  return lost(`Higgsfield failed while handling the request (HTTP ${status}).`);
}

export function createHiggsfieldPresenterProvider(config: HiggsfieldConfig): PresenterVideoProvider {
  if (config.testOnly && !testHooksAllowed()) throw new Error('Higgsfield test hooks can only be used in a test run.');
  const apiKey = config.apiKey?.trim() ?? '';
  const match = /^([^\s:]+):(\S+)$/.exec(apiKey);
  if (!match) throw new PresenterVideoError('auth', 'The Higgsfield key must be KEY_ID:KEY_SECRET, exactly as the console shows it.');
  const [, keyId, keySecret] = match as unknown as [string, string, string];
  const base = (config.baseUrl ?? HIGGSFIELD_BASE_URL).replace(/\/+$/, '');
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? 30_000;
  const prices = config.prices ?? loadPresenterPriceTable();
  const expiresAfter = config.expiresAfterSeconds ?? HIGGSFIELD_EXPIRES_AFTER_S;
  if (!Number.isInteger(expiresAfter) || expiresAfter < 3_600) throw new ValidationError('Hf-Expires-After must be at least 3600 seconds.');
  const auth = { Authorization: `Key ${apiKey}` };
  // The console's Soul ID reference documents only the legacy headers; both are sent there.
  const legacyAuth = { ...auth, 'hf-api-key': keyId, 'hf-secret': keySecret };

  /** An upload or input address Higgsfield names: public https on the default port, never a private or local host. */
  function allowedUrl(value: unknown): string | null {
    const https = publicHttpsUrlOrNull(value);
    if (https) return https;
    if (config.testOnly?.allowHttpUploads && typeof value === 'string' && /^http:\/\/127\.0\.0\.1:\d+\//.test(value)) return value;
    return null;
  }

  // Every call that carries the key: redirects are never followed (fetch would forward the legacy
  // `hf-secret` header to another origin); a 3xx answer is an error.
  async function call(method: string, path: string, what: string, opts: { json?: unknown; signal?: AbortSignal; legacy?: boolean } = {}): Promise<HttpAnswer> {
    try {
      const res = await doFetch(`${base}${path}`, {
        method,
        headers: { ...(opts.legacy ? legacyAuth : auth), Accept: 'application/json', ...(opts.json !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined,
        redirect: 'manual',
        signal: deadline(timeoutMs, opts.signal),
      });
      return await readAnswer(res);
    } catch (error) {
      throw readFailure(error, what, opts.signal);
    }
  }

  function readError(answer: HttpAnswer, what: string): PresenterVideoError {
    const { status, body, headers } = answer;
    const correlationId = correlationOf(headers);
    if (status === 401 || status === 403) return new PresenterVideoError('auth', `Higgsfield refused the API key while ${what}.`, { httpStatus: status, correlationId });
    if (status === 429) return new PresenterVideoError('rate_limited', `Higgsfield is limiting requests while ${what}.`, { httpStatus: status, retryable: true, retryAfterMs: retryAfterMs(headers, body, config.now()), correlationId });
    if (status >= 500) return new PresenterVideoError('unavailable', `Higgsfield failed while ${what} (HTTP ${status}).`, { httpStatus: status, retryable: true, correlationId });
    return new PresenterVideoError('bad_response', `Higgsfield answered HTTP ${status} while ${what}.`, { httpStatus: status, correlationId });
  }

  /** Presigned upload of one private input; returns its public URL. */
  async function upload(input: MediaInput, signal?: AbortSignal): Promise<string> {
    verifyMediaInput(input);
    const contentType = input.mime === 'audio/x-wav' ? 'audio/wav' : input.mime;
    const answer = await call('POST', '/files/generate-upload-url', 'preparing an upload', { json: { content_type: contentType }, signal });
    if (answer.status !== 200 && answer.status !== 201) {
      const error = readError(answer, 'preparing an upload');
      throw new PresenterVideoError('upload_failed', error.message, { httpStatus: answer.status, retryable: error.retryable || answer.status >= 500, correlationId: error.correlationId });
    }
    const parsed = uploadSchema.safeParse(answer.body);
    const publicUrl = parsed.success ? allowedUrl(parsed.data.public_url) : null;
    const uploadUrl = parsed.success ? allowedUrl(parsed.data.upload_url) : null;
    if (!parsed.success || !publicUrl || !uploadUrl) throw new PresenterVideoError('upload_failed', 'Higgsfield returned an upload address this app will not use.');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed.data.upload_headers ?? {})) {
      if (typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(name) && !/^(authorization|cookie|host)$/i.test(name) && value.length <= 1_000) headers[name] = value;
    }
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = contentType;
    let res: Response;
    try {
      // A private reference or voice line: sent only to the address named, never along a redirect.
      res = await doFetch(uploadUrl, {
        method: 'PUT',
        headers,
        body: new Blob([new Uint8Array(input.bytes)], { type: contentType }),
        redirect: 'manual',
        credentials: 'omit',
        signal: deadline(config.uploadTimeoutMs ?? 120_000, signal),
      });
      await res.body?.cancel().catch(() => undefined);
    } catch (error) {
      throw new PresenterVideoError('upload_failed', isAbortLike(error) ? 'The upload to Higgsfield did not finish in time.' : 'The upload to Higgsfield broke off.', { retryable: true });
    }
    if (res.status >= 300 && res.status < 400) throw new PresenterVideoError('upload_failed', `The upload address redirected elsewhere (HTTP ${res.status}); the file was not sent there.`, { httpStatus: res.status });
    if (!res.ok) throw new PresenterVideoError('upload_failed', `The upload to Higgsfield storage failed (HTTP ${res.status}).`, { httpStatus: res.status, retryable: true });
    return publicUrl;
  }

  /** The endpoint, body and meter for an operation, given the public URLs of its inputs. */
  function requestFor(op: GenerationOp, urls: Map<string, string>): { path: string; body: Record<string, unknown>; meter: Meter; prompt?: string } {
    const url = (input: MediaInput) => urls.get(input.sha256) ?? '';
    switch (op.type) {
      case 'identity_sheet': {
        const age = op.selection.age;
        if (age && (age.length !== 1 || age[0] !== 'adult')) throw new ValidationError('An AI presenter is always an adult: the age selection is ["adult"].');
        return {
          path: `/${HIGGSFIELD_MODELS.sheet}`,
          body: { tier: 'normal', selection: { ...op.selection, age: ['adult'] }, brief: op.brief, image_url: null, item_image_urls: [], seed: op.seed, variation_index: 0, trait_variants: null },
          meter: { unit: 'request', quantity: 1, model: HIGGSFIELD_MODELS.sheet },
          prompt: op.brief,
        };
      }
      case 'portrait_candidates': {
        const batch = op.count === 1 ? 1 : 4;
        return {
          path: `/${HIGGSFIELD_MODELS.image}`,
          body: { prompt: op.prompt, aspect_ratio: '9:16', resolution: '1080p', enhance_prompt: false, seed: derivedSeed(op.prompt), batch_size: batch, style_id: HIGGSFIELD_DEFAULT_STYLE_ID },
          meter: { unit: 'image', quantity: batch, model: HIGGSFIELD_MODELS.image, variant: '1080p' },
          prompt: op.prompt,
        };
      }
      case 'portrait_set':
        return {
          path: `/${HIGGSFIELD_MODELS.imageToImage}`,
          body: { image_url: url(op.source), prompt: op.prompt, aspect_ratio: '9:16', resolution: '1080p', enhance_prompt: false, seed: op.seed, batch_size: op.batch, style_id: HIGGSFIELD_DEFAULT_STYLE_ID },
          meter: { unit: 'image', quantity: op.batch, model: HIGGSFIELD_MODELS.imageToImage, variant: '1080p' },
          prompt: op.prompt,
        };
      case 'reference_view': {
        const seed = op.seed ?? derivedSeed(op.prompt);
        if (op.soul) {
          return {
            path: `/${HIGGSFIELD_MODELS.image}`,
            body: {
              prompt: op.prompt,
              custom_reference_id: op.soul.customReferenceId,
              custom_reference_strength: op.soul.strength,
              aspect_ratio: '9:16',
              resolution: '1080p',
              enhance_prompt: false,
              seed,
              batch_size: 1,
              style_id: op.soul.styleId,
            },
            meter: { unit: 'image', quantity: 1, model: HIGGSFIELD_MODELS.image, variant: '1080p' },
            prompt: op.prompt,
          };
        }
        return {
          path: `/${HIGGSFIELD_MODELS.imageToImage}`,
          body: { image_url: url(op.sources[0]!), prompt: op.prompt, aspect_ratio: '9:16', resolution: '1080p', enhance_prompt: false, seed, batch_size: 1, style_id: HIGGSFIELD_DEFAULT_STYLE_ID },
          meter: { unit: 'image', quantity: 1, model: HIGGSFIELD_MODELS.imageToImage, variant: '1080p' },
          prompt: op.prompt,
        };
      }
      case 'identity_training':
        return {
          path: '/v1/custom-references',
          body: { name: op.name, model_version: 'v2', input_images: op.images.map((img) => ({ type: 'image_url', image_url: url(img) })) },
          meter: { unit: 'request', quantity: 1, model: HIGGSFIELD_MODELS.training },
        };
      case 'clip': {
        const { identity, clip, inputs } = op;
        const seconds = providerClipSeconds('higgsfield', clip.speech, clip.durationMs);
        if (clip.speech === 'lip_sync') {
          if (identity.models.video !== HIGGSFIELD_MODELS.video) throw new ValidationError(`This presenter look pins ${identity.models.video}; talking clips use ${HIGGSFIELD_MODELS.video}.`);
          const prompt = buildWanClipPrompt(clip);
          return {
            path: `/${HIGGSFIELD_MODELS.video}`,
            body: {
              image_url: url(inputs.keyframe),
              audio_url: clip.voiceLine ? (urls.get(`audio:${clip.voiceLine.sha256}`) ?? '') : '',
              prompt,
              negative_prompt: identity.negativePrompt ?? WAN_NEGATIVE_PROMPT,
              duration: seconds,
              resolution: '720p',
              ...(identity.seed !== undefined ? { seed: identity.seed } : {}),
              prompt_extend: false,
              multi_shots: false,
            },
            meter: { unit: 'second', quantity: seconds, model: HIGGSFIELD_MODELS.video, variant: '720p' },
            prompt,
          };
        }
        const silentModel = identity.models.videoSilent ?? HIGGSFIELD_MODELS.videoSilent;
        if (silentModel !== HIGGSFIELD_MODELS.videoSilent) throw new ValidationError(`This presenter look pins ${silentModel}; silent shots use ${HIGGSFIELD_MODELS.videoSilent}.`);
        const prompt = buildSilentMotionPrompt(clip);
        return {
          path: `/${HIGGSFIELD_MODELS.videoSilent}`,
          body: { image_url: url(inputs.keyframe), prompt, duration: seconds, sound: 'off', cfg_scale: 0.5, multi_shots: false },
          meter: { unit: 'second', quantity: seconds, model: HIGGSFIELD_MODELS.videoSilent, variant: 'sound_off' },
          prompt,
        };
      }
    }
  }

  /** Inputs an operation uploads, keyed by sha256 (the voice line under `audio:`). */
  function inputsOf(op: GenerationOp): { key: string; input: MediaInput }[] {
    switch (op.type) {
      case 'portrait_set':
        return [{ key: op.source.sha256, input: op.source }];
      case 'reference_view':
        return op.soul ? [] : [{ key: op.sources[0]!.sha256, input: op.sources[0]! }];
      case 'identity_training':
        return op.images.map((input) => ({ key: input.sha256, input }));
      case 'clip':
        return [{ key: op.inputs.keyframe.sha256, input: op.inputs.keyframe }];
      default:
        return [];
    }
  }

  function webhookQuery(webhookUrl: string | undefined, training: boolean): Record<string, string> {
    if (!webhookUrl || training) return {};
    const url = httpsUrlOrNull(webhookUrl);
    if (!url) throw new ValidationError('The Higgsfield webhook must be a public https address without credentials.');
    return { hf_webhook: url };
  }

  return {
    id: 'higgsfield',
    label: PRESENTER_VIDEO_LABELS.higgsfield,
    simulated: false,
    capabilities: {
      idempotentSubmit: true,
      webhooks: true,
      billedCostInResult: false,
      lipSync: 'from_audio',
      presetVoices: false,
      identityTraining: true,
      clipSeconds: { min: 3, max: 15, allowed: [5, 10, 15] },
      maxReferenceImages: 1,
      ops: ['portrait_candidates', 'identity_sheet', 'portrait_set', 'reference_view', 'identity_training', 'clip'],
    },

    async prepare(rawOp, ctl) {
      const op = generationOpSchema.parse(rawOp);
      const training = op.type === 'identity_training';
      const query = webhookQuery(ctl.webhookUrl, training);
      if (op.type === 'clip') {
        const { identity, clip, inputs } = op;
        if (identity.provider !== 'higgsfield') throw new ValidationError('This presenter look was made with another provider; Higgsfield does not make its clips.');
        verifyClipInputs(identity, clip, inputs);
        if (clip.speech === 'lip_sync' && !clip.voiceLine) {
          throw new ValidationError('Higgsfield talking clips follow the approved voice line; without one (no xAI key for speech) the shot is silent.');
        }
      }
      // Guard every prompt we send, and the spoken line even though only its audio is sent.
      const draft = requestFor(op, new Map());
      if (draft.prompt !== undefined || op.type === 'clip') {
        assertAssembledPrompt(draft.prompt ?? '', { allowedNames: ctl.allowedNames, lineNames: ctl.lineNames, ...(op.type === 'clip' ? { lines: [op.clip.line] } : {}) });
      }
      const urls = new Map<string, string>();
      for (const { key, input } of inputsOf(op)) {
        if (!urls.has(key)) urls.set(key, await upload(input, ctl.signal));
      }
      if (op.type === 'clip' && op.clip.speech === 'lip_sync' && op.clip.voiceLine) {
        const voice = op.clip.voiceLine;
        const info = parseWav(voice.bytes);
        if (info.durationMs > WAN_MAX_AUDIO_MS) throw new ValidationError('The voice line is longer than the 30 seconds Wan 2.6 accepts.');
        let padded: Uint8Array;
        try {
          padded = padWav(voice.bytes, WAN_MIN_AUDIO_MS);
        } catch {
          throw new ValidationError('The voice line must be integer PCM WAV to be padded to the 3 seconds Wan 2.6 needs.');
        }
        const audio: MediaInput = padded === voice.bytes ? voice : { ...voice, mime: 'audio/wav', bytes: padded, sha256: sha256Hex(padded) };
        urls.set(`audio:${voice.sha256}`, await upload(audio, ctl.signal));
      }
      const { path, body, meter, prompt } = requestFor(op, urls);
      return { v: 1, provider: 'higgsfield', op: op.type, path, query, body, record: body, requestHash: requestHashOf(path, query, body), resendable: true, meter, ...(prompt !== undefined ? { prompt } : {}) } satisfies PreparedRequest;
    },

    async quote(rawOp, quoteOpts = {}): Promise<Quote> {
      const op = generationOpSchema.parse(rawOp);
      const published = (meter: Meter, why: string): Quote => {
        const priced = meterMicroUsd(prices, 'higgsfield', meter);
        if (!priced) throw new BlockedError('missing_quote', `There is no Higgsfield price for ${meter.model}, so nothing was reserved.`);
        return buildQuote({ microUsd: priced.microUsd, margin: 0, conv: config.cost, source: 'published_rate', basis: `Higgsfield list price: ${describeMeter(meter, priced.row)}. ${why}` });
      };
      if (op.type === 'identity_training') return published({ unit: 'request', quantity: 1, model: HIGGSFIELD_MODELS.training }, 'Soul ID training has no estimate endpoint.');
      const prepared = quoteOpts.prepared;
      if (!prepared && inputsOf(op).length > 0) {
        return published(requestFor(op, new Map()).meter, 'The exact estimate needs the uploaded inputs; this is the published rate.');
      }
      const { path, body } = prepared ?? requestFor(op, new Map());
      let answer: HttpAnswer;
      try {
        answer = await call('POST', `/estimate${path}`, 'estimating the cost', { json: body, signal: quoteOpts.signal });
      } catch (error) {
        throw new BlockedError('missing_quote', `Higgsfield's estimate could not be fetched (${error instanceof Error ? error.message : 'no answer'}), so nothing was reserved.`);
      }
      const parsed = estimateSchema.safeParse(answer.body);
      const micro = answer.status === 200 && parsed.success ? usdToMicroUsd(parsed.data.usd) : null;
      if (micro === null) {
        throw new BlockedError('missing_quote', `Higgsfield did not return an estimate (HTTP ${answer.status}), so nothing was reserved.`, { correlationId: correlationOf(answer.headers) ?? null });
      }
      return buildQuote({ microUsd: micro, margin: 0, conv: config.cost, source: 'provider_estimate', basis: `Higgsfield's estimate for this exact request: $${parsed.success ? String(parsed.data.usd) : '?'}. Higgsfield charges that fixed rate, and nothing for failed or moderated requests.` });
    },

    async submit(req, ctl): Promise<SubmitOutcome> {
      if (req.provider !== 'higgsfield') throw new ValidationError('This request was prepared for another provider.');
      if (!isValidIdempotencyKey(ctl.idempotencyKey)) throw new ValidationError('The idempotency key must be 1–255 visible ASCII characters.');
      if (requestHashOf(req.path, req.query, req.record) !== req.requestHash) throw new ValidationError('The request changed after it was prepared.');
      if (hasMediaMarker(req.body)) throw new ValidationError('The request still holds stored stand-ins instead of input addresses.');
      const training = req.op === 'identity_training';
      const url = new URL(`${base}${req.path}`);
      for (const [k, v] of Object.entries(req.query)) url.searchParams.set(k, v);
      const headers: Record<string, string> = {
        ...(training ? legacyAuth : auth),
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Idempotency-Key': ctl.idempotencyKey,
        ...(training ? {} : { 'Hf-Expires-After': String(expiresAfter) }),
      };
      let res: Response;
      try {
        // Canonical JSON (sorted keys): a resend rebuilt from the stored record (a jsonb column,
        // which does not keep key order) is byte-identical to the first send, as the key requires.
        res = await doFetch(url, { method: 'POST', headers, body: canonicalJson(req.body), redirect: 'manual', signal: deadline(config.submitTimeoutMs ?? 60_000, ctl.signal) });
      } catch (error) {
        if (provedNotSent(error)) return { kind: 'rejected', retryable: true, code: 'network_not_sent', message: 'Higgsfield could not be reached; nothing was sent.' };
        const why = isAbortLike(error) ? 'Higgsfield did not answer in time.' : 'The connection to Higgsfield broke off.';
        return { kind: 'unknown', resendSafe: !training, message: training ? `${why} Look the reference up by its name before doing anything else.` : `${why} Sending it again with the same key is safe.` };
      }
      let answer: HttpAnswer;
      try {
        answer = await readAnswer(res);
      } catch {
        answer = { status: res.status, headers: res.headers, body: null };
      }
      return classifyHiggsfieldSubmit(answer, config.now(), { training });
    },

    async reconcile(req, opts = {}) {
      if (req.op !== 'identity_training') return null;
      const name = typeof req.record.name === 'string' ? req.record.name : null;
      if (!name) return null;
      for (let page = 1; page <= 5; page++) {
        const answer = await call('GET', `/v1/custom-references/list?page=${page}&page_size=50`, 'looking up a Soul ID', { signal: opts.signal, legacy: true });
        if (answer.status !== 200) throw readError(answer, 'looking up a Soul ID');
        const parsed = listSchema.safeParse(answer.body);
        if (!parsed.success) throw new PresenterVideoError('bad_response', 'Higgsfield returned a Soul ID list this app cannot read.', { retryable: true });
        const found = parsed.data.items.find((item) => item.name === name);
        const id = found ? safeRequestId(found.id) : null;
        if (id) return { kind: 'accepted', providerRequestId: id, meta: { kind: 'custom_reference', reconciled: true, status: sanitizeCode(found?.status) ?? null } };
        if (parsed.data.items.length === 0 || (parsed.data.total_pages !== undefined && page >= parsed.data.total_pages)) break;
      }
      return null;
    },

    async poll(ref, pollOpts = {}): Promise<PollOutcome> {
      const id = safeRequestId(ref.providerRequestId);
      if (!id) throw new ValidationError('That is not a Higgsfield request id.');
      if (ref.op === 'identity_training') {
        const answer = await call('GET', `/v1/custom-references/${id}`, 'checking a Soul ID', { signal: pollOpts.signal, legacy: true });
        if (answer.status === 404) return { kind: 'failed', code: 'not_found', message: 'Higgsfield has no such Soul ID for this account.', charged: 'unknown' };
        if (answer.status !== 200) throw readError(answer, 'checking a Soul ID');
        const parsed = referenceSchema.safeParse(answer.body);
        if (!parsed.success) throw new PresenterVideoError('bad_response', 'Higgsfield returned a Soul ID this app cannot read.', { retryable: true });
        const status = parsed.data.status ?? 'not_ready';
        if (status === 'completed') return { kind: 'succeeded', outputs: [], model: HIGGSFIELD_MODELS.training, meta: { customReferenceId: id, providerStatus: status } };
        if (status === 'failed') {
          const reason = sanitizeMessage(typeof parsed.data.fail_reason === 'string' ? parsed.data.fail_reason : undefined);
          return { kind: 'failed', code: 'training_failed', message: reason ? `Higgsfield could not train the Soul ID: ${reason}` : 'Higgsfield could not train the Soul ID.', charged: 'unknown' };
        }
        return { kind: 'pending', providerStatus: sanitizeCode(status) ?? 'unknown' };
      }
      const answer = await call('GET', `/requests/${id}/status`, 'checking a generation', { signal: pollOpts.signal });
      if (answer.status === 404) return { kind: 'failed', code: 'not_found', message: 'Higgsfield no longer has this request.', charged: 'unknown' };
      if (answer.status !== 200) throw readError(answer, 'checking a generation');
      const parsed = statusSchema.safeParse(answer.body);
      if (!parsed.success) throw new PresenterVideoError('bad_response', 'Higgsfield returned a status this app cannot read.', { retryable: true });
      const r = parsed.data;
      const correlationId = correlationOf(answer.headers) ?? null;
      switch (r.status) {
        case 'queued':
        case 'in_progress':
          return { kind: 'pending', providerStatus: r.status };
        case 'failed':
          return { kind: 'failed', code: 'failed', message: `Higgsfield: ${sanitizeMessage(typeof r.error === 'string' ? r.error : undefined) ?? 'the generation failed.'}`, charged: 'no' };
        case 'nsfw':
          return { kind: 'moderated', message: "Higgsfield's moderation rejected the input or the output.", charged: 'no' };
        case 'canceled':
        case 'cancelled':
          return { kind: 'cancelled' };
        case 'completed': {
          const video = ref.op === 'clip';
          const raw: { url: string; mime: string }[] = [
            ...(r.video ? [{ url: r.video.url, mime: 'video/mp4' }] : []),
            ...(r.images ?? []).map((m) => ({ url: m.url, mime: 'image/png' })),
          ];
          const outputs: PollOutput[] = raw.flatMap((o) => {
            const url = httpsUrlOrNull(o.url);
            return url && (video ? o.mime === 'video/mp4' : o.mime !== 'video/mp4') ? [{ url, mime: o.mime }] : [];
          });
          if (outputs.length === 0) return { kind: 'failed', code: 'no_output', message: 'Higgsfield finished without an output.', charged: 'unknown' };
          const expiresAt = r.expires_at ? new Date(r.expires_at) : undefined;
          return {
            kind: 'succeeded',
            outputs,
            ...(expiresAt && !Number.isNaN(expiresAt.getTime()) ? { expiresAt } : {}),
            meta: { providerStatus: 'completed', correlationId },
          };
        }
        default:
          return { kind: 'pending', providerStatus: sanitizeCode(r.status) ?? 'unknown' };
      }
    },

    async cancel(ref, cancelOpts = {}) {
      if (ref.op === 'identity_training') return 'unsupported';
      const id = safeRequestId(ref.providerRequestId);
      if (!id) throw new ValidationError('That is not a Higgsfield request id.');
      const answer = await call('POST', `/requests/${id}/cancel`, 'cancelling a request', { signal: cancelOpts.signal });
      if (answer.status >= 200 && answer.status < 300) return 'cancelled';
      if (answer.status === 400) return 'too_late';
      if (answer.status === 404) throw new PresenterVideoError('not_found', 'Higgsfield has no such request for this account.', { httpStatus: 404 });
      throw readError(answer, 'cancelling a request');
    },

    async forget(ref, forgetOpts = {}) {
      if (ref.op === 'identity_training') return; // the Soul ID is the identity: it is kept
      const id = safeRequestId(ref.providerRequestId);
      if (!id) throw new ValidationError('That is not a Higgsfield request id.');
      const answer = await call('DELETE', `/requests/${id}`, 'deleting request data', { signal: forgetOpts.signal });
      if ((answer.status >= 200 && answer.status < 300) || answer.status === 404) return;
      if (answer.status === 409) throw new PresenterVideoError('still_running', 'Higgsfield is still running this request; its data can be deleted once it finishes.', { httpStatus: 409, retryable: true });
      throw readError(answer, 'deleting request data');
    },

    async download(output, downloadOpts) {
      const expect = expectedKinds(downloadOpts.op);
      const maxBytes = downloadOpts.op === 'clip' ? (config.maxVideoBytes ?? 200 * 1_048_576) : (config.maxImageBytes ?? 64 * 1_048_576);
      if (output.inline) return inlineOutput(output, expect, maxBytes);
      if (!output.url) throw new PresenterVideoError('download_failed', 'The output has no address.');
      return downloadOutput(output.url, {
        allowHosts: config.downloadHosts ?? HIGGSFIELD_DOWNLOAD_HOSTS,
        maxBytes,
        timeoutMs: config.downloadTimeoutMs ?? 120_000,
        expect,
        signal: downloadOpts.signal,
        fetch: doFetch,
        testOnly: config.testOnly,
      });
    },

    verifyWebhook(rawBody, headers, secret) {
      const verdict = verifyHiggsfieldWebhook(rawBody, headers, secret, config.now());
      if (!verdict.ok) return null;
      return { providerRequestId: verdict.providerRequestId, eventId: verdict.eventId, signed: verdict.signed, status: verdict.status };
    },
  };
}

/* ───────────── usage analytics (reconciliation) ───────────── */

const usageSchema = z.looseObject({
  time_series: z
    .array(z.looseObject({ bucket: z.string().optional(), results: z.array(z.looseObject({ model: z.string(), cost: z.union([z.string(), z.number()]), currency: z.string().optional() })).default([]) }))
    .default([]),
  total: z.number().optional(),
  page: z.number().optional(),
  limit: z.number().optional(),
});

export interface HiggsfieldUsage {
  /** Estimated USD of completed generations in the range, in micro-USD. */
  totalMicroUsd: number;
  byModel: Record<string, number>;
  /** False when more pages existed than were read. */
  complete: boolean;
}

/**
 * `GET /models/usage` summed over a range of at most 31 days (presenter-video design §12). This
 * is Higgsfield's analytics, "not a billing record": the weekly reconciliation compares it with
 * the quoted settlements and raises an attention item past a 5 % gap, it never settles costs.
 */
export async function readHiggsfieldUsage(config: Pick<HiggsfieldConfig, 'apiKey' | 'baseUrl' | 'fetch' | 'timeoutMs'>, range: { start: Date; end: Date; signal?: AbortSignal }): Promise<HiggsfieldUsage> {
  const span = range.end.getTime() - range.start.getTime();
  if (!(span > 0) || span > 31 * 86_400_000) throw new ValidationError('Usage can be read for 1 second to 31 days at a time.');
  const base = (config.baseUrl ?? HIGGSFIELD_BASE_URL).replace(/\/+$/, '');
  const doFetch = config.fetch ?? fetch;
  const byModel: Record<string, number> = {};
  let totalMicroUsd = 0;
  for (let page = 1; page <= 10; page++) {
    const url = new URL(`${base}/models/usage`);
    url.searchParams.set('start', range.start.toISOString());
    url.searchParams.set('end', range.end.toISOString());
    url.searchParams.set('timeframe', 'day');
    url.searchParams.set('expand', 'time_series');
    url.searchParams.set('page', String(page));
    url.searchParams.set('limit', '100');
    let answer: HttpAnswer;
    try {
      const res = await doFetch(url, { method: 'GET', headers: { Authorization: `Key ${config.apiKey.trim()}`, Accept: 'application/json' }, redirect: 'manual', signal: deadline(config.timeoutMs ?? 30_000, range.signal) });
      answer = await readAnswer(res);
    } catch (error) {
      throw readFailure(error, 'Reading Higgsfield usage', range.signal);
    }
    if (answer.status === 401 || answer.status === 403) throw new PresenterVideoError('auth', 'Higgsfield refused the API key while reading usage.', { httpStatus: answer.status });
    if (answer.status !== 200) throw new PresenterVideoError('unavailable', `Higgsfield answered HTTP ${answer.status} for usage.`, { httpStatus: answer.status, retryable: true });
    const parsed = usageSchema.safeParse(answer.body);
    if (!parsed.success) throw new PresenterVideoError('bad_response', 'Higgsfield returned usage this app cannot read.');
    for (const bucket of parsed.data.time_series) {
      for (const row of bucket.results) {
        if (row.currency && row.currency.toUpperCase() !== 'USD') continue;
        const micro = usdToMicroUsd(row.cost);
        const model = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,119}$/.test(row.model) ? row.model : null;
        if (micro === null || !model) continue;
        byModel[model] = (byModel[model] ?? 0) + micro;
        totalMicroUsd += micro;
      }
    }
    const { total, limit } = parsed.data;
    if (total === undefined || limit === undefined || page * limit >= total || parsed.data.time_series.length === 0) return { totalMicroUsd, byModel, complete: true };
  }
  return { totalMicroUsd, byModel, complete: false };
}
