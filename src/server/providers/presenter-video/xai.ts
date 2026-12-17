/**
 * xAI Grok Imagine adapter (presenter-video design §7.1): plain `fetch`, `Authorization: Bearer`.
 *
 * - Talking clips: `grok-imagine-video-1.5` (pinned dated alias) reference-to-video. The approved
 *   keyframe is the pinned first frame (`<IMAGE_0>`), the references follow (`<IMAGE_1…>`), the
 *   preset voice is `<AUDIO_0>`, and the model speaks the line written in the prompt.
 * - Identity stills: `grok-imagine-image-2.0` generations and edits, `deferred: true`. Deferred
 *   image requests only return URLs (xAI's REST reference), so stills are downloaded, never
 *   returned inline.
 * - Speech: `POST /v1/tts` in the same preset voice, 48 kHz WAV (AudioSeal-watermarked by xAI).
 * - Inputs travel as data URIs: no private image ever needs a public URL.
 *
 * xAI documents no idempotency key and no cancel: a paid POST that times out or fails with a
 * 5xx is `unknown` and is never sent again. Each result reports its billed cost
 * (`usage.cost_in_usd_ticks`), which is what the cost is settled on.
 */
import { z } from 'zod';
import { sha256Hex } from '@/lib/crypto';
import { ValidationError } from '@/lib/errors';
import { sanitizeCode, sanitizeMessage } from '../publishing/sanitize';
import { downloadOutput, expectedKinds, inlineOutput, type DownloadTestHooks } from './download';
import { assertAssembledPrompt } from './guard';
import { deadline, httpsUrlOrNull, isAbortLike, provedNotSent, providerCode, providerMessage, readAnswer, readFailure, retryAfterMs, safeRequestId, type HttpAnswer } from './http';
import { isValidIdempotencyKey, providerClipSeconds, requestHashOf } from './identity';
import { dataUri, hasMediaMarker, mediaMarker, verifyClipInputs, verifyMediaInput } from './inputs';
import { buildQuote, describeMeter, loadPresenterPriceTable, loadReserveMargin, meterMicroUsd, ticksToMicroUsd, type CostConversion, type PresenterPriceRow } from './prices';
import { buildClipPrompt, promptSafe, ttsSafeText } from './prompt';
import {
  PRESENTER_VIDEO_LABELS,
  PresenterVideoError,
  generationOpSchema,
  type Charged,
  type GenerationOp,
  type Meter,
  type PollOutcome,
  type PreparedRequest,
  type PresenterVideoProvider,
  type Quote,
  type SubmitOutcome,
  type VoiceOption,
  type VoiceProvider,
} from './types';
import { isWav, parseWav } from './wav';

export const XAI_BASE_URL = 'https://api.x.ai';
export const XAI_VIDEO_MODEL = 'grok-imagine-video-1.5-2026-05-30';
export const XAI_IMAGE_MODEL = 'grok-imagine-image-2.0';
/** Price-table name for speech (the TTS endpoint takes no model). */
export const XAI_TTS_MODEL = 'xai-tts';
/** Output hosts: vidgen.x.ai is documented for videos; xAI serves its media from x.ai hosts. */
export const XAI_DOWNLOAD_HOSTS: readonly string[] = ['vidgen.x.ai', 'imgen.x.ai', '*.x.ai'];

export interface XaiConfig {
  apiKey: string;
  now: () => Date;
  cost: CostConversion;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Reads (polls, the voice list). Default 30 s. */
  timeoutMs?: number;
  /** Paid POSTs, whose bodies carry the images. Default 120 s. */
  submitTimeoutMs?: number;
  /** Speech. Default 60 s. */
  ttsTimeoutMs?: number;
  downloadTimeoutMs?: number;
  downloadHosts?: readonly string[];
  maxVideoBytes?: number;
  maxImageBytes?: number;
  imageModel?: string;
  prices?: readonly PresenterPriceRow[];
  reserveMargin?: number;
  testOnly?: DownloadTestHooks;
}

const USER = /^[A-Za-z0-9_.-]{1,64}$/;
/** Inline media per request (before base64): xAI takes images as data URIs, so keep bodies sane. */
const MAX_INLINE_BYTES = 50 * 1_048_576;

function checkInlineSize(inputs: readonly { bytes: Uint8Array }[]): void {
  const total = inputs.reduce((sum, input) => sum + input.bytes.byteLength, 0);
  if (total > MAX_INLINE_BYTES) throw new ValidationError('The images for this request are too large together (over 50 MB). Use smaller reference images.');
}

const usageSchema = z.looseObject({ cost_in_usd_ticks: z.number().nonnegative().nullable().optional() }).nullable().optional();
const errorSchema = z.looseObject({ code: z.unknown().optional(), message: z.unknown().optional() }).nullable().optional();
const acceptedSchema = z.looseObject({ request_id: z.string() });
const videoPollSchema = z.looseObject({
  status: z.string(),
  progress: z.number().nullable().optional(),
  model: z.string().nullable().optional(),
  video: z
    .looseObject({ url: z.string().nullable().optional(), duration: z.number().nullable().optional(), respect_moderation: z.boolean().nullable().optional() })
    .nullable()
    .optional(),
  error: errorSchema,
  usage: usageSchema,
});
const imagePollSchema = z.looseObject({
  status: z.string().optional(),
  data: z
    .array(z.looseObject({ url: z.string().nullable().optional(), mime_type: z.string().nullable().optional(), respect_moderation: z.boolean().nullable().optional() }))
    .nullable()
    .optional(),
  error: errorSchema,
  usage: usageSchema,
});
const voicesSchema = z.looseObject({ voices: z.array(z.looseObject({ voice_id: z.string(), name: z.string().optional(), description: z.string().nullable().optional() })) });

/** Billed micro-USD from `usage.cost_in_usd_ticks`, when reported. */
function billedOf(usage: z.infer<typeof usageSchema>): number | undefined {
  const ticks = usage?.cost_in_usd_ticks;
  return typeof ticks === 'number' ? ticksToMicroUsd(ticks) : undefined;
}

function chargedOf(billed: number | undefined): Charged {
  if (billed === undefined) return 'unknown';
  return billed > 0 ? 'yes' : 'no';
}

/** A failed or filtered xAI result, in our terms. Moderation is never retried automatically. */
function failureOf(error: z.infer<typeof errorSchema>, billed: number | undefined): PollOutcome {
  const code = sanitizeCode(error?.code) ?? 'failed';
  const message = sanitizeMessage(error?.message) ?? 'xAI could not finish the generation.';
  const charged = chargedOf(billed);
  if (code === 'invalid_argument' && /moderat|content polic|safety|blocked/i.test(message)) {
    return { kind: 'moderated', message: `xAI's moderation stopped it: ${message}`, billedMicroUsd: billed, charged };
  }
  return { kind: 'failed', code, message: `xAI: ${message}`, billedMicroUsd: billed, charged };
}

const REJECT_CODE: Record<number, string> = { 400: 'invalid_request', 401: 'auth', 403: 'permission_denied', 404: 'not_found', 413: 'too_large', 422: 'invalid_request' };

/** What a paid POST's answer means. 5xx and unreadable 2xx are unknown: xAI has no idempotency. */
export function classifyXaiSubmit(answer: HttpAnswer, now: Date): SubmitOutcome {
  const { status, body, headers } = answer;
  const text = providerMessage(body);
  if (status >= 200 && status < 300) {
    const parsed = acceptedSchema.safeParse(body);
    const id = parsed.success ? safeRequestId(parsed.data.request_id) : null;
    if (id) return { kind: 'accepted', providerRequestId: id, meta: {} };
    return { kind: 'unknown', resendSafe: false, message: 'xAI accepted the request but its answer could not be read. It may exist: it is never sent again.' };
  }
  if (status >= 300 && status < 400) {
    return { kind: 'rejected', retryable: false, code: 'redirected', message: `xAI answered with a redirect (HTTP ${status}) instead of taking the request; it was not followed, so the key went nowhere else.`, httpStatus: status };
  }
  if (status === 429) {
    return { kind: 'rejected', retryable: true, retryAfterMs: retryAfterMs(headers, body, now), code: providerCode(body) ?? 'rate_limited', message: 'xAI is limiting requests. Nothing was created.', httpStatus: status };
  }
  if (status >= 400 && status < 500) {
    const code = REJECT_CODE[status] ?? 'rejected';
    return { kind: 'rejected', retryable: false, code, message: text ? `xAI refused the request: ${text}` : `xAI refused the request (HTTP ${status}).`, httpStatus: status };
  }
  return { kind: 'unknown', resendSafe: false, message: `xAI failed while handling the request (HTTP ${status}). It may exist: it is never sent again.` };
}

function checkUser(user: string): string {
  if (!USER.test(user)) throw new ValidationError('Send a pseudonymous workspace id as the user, never an email or a name.');
  return user;
}

export function createXaiPresenterProvider(config: XaiConfig): PresenterVideoProvider {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) throw new PresenterVideoError('auth', 'No xAI API key is configured.');
  const base = (config.baseUrl ?? XAI_BASE_URL).replace(/\/+$/, '');
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? 30_000;
  const submitTimeoutMs = config.submitTimeoutMs ?? 120_000;
  const imageModel = config.imageModel ?? XAI_IMAGE_MODEL;
  const prices = config.prices ?? loadPresenterPriceTable();
  const margin = config.reserveMargin ?? loadReserveMargin();
  const auth = { Authorization: `Bearer ${apiKey}` };

  async function get(path: string, what: string, signal?: AbortSignal): Promise<HttpAnswer> {
    try {
      // Calls that carry the key never follow a redirect.
      const res = await doFetch(`${base}${path}`, { method: 'GET', headers: { ...auth, Accept: 'application/json' }, redirect: 'manual', signal: deadline(timeoutMs, signal) });
      return await readAnswer(res);
    } catch (error) {
      throw readFailure(error, what, signal);
    }
  }

  function readError(answer: HttpAnswer, what: string): PresenterVideoError {
    const { status, body, headers } = answer;
    if (status === 401 || status === 403) return new PresenterVideoError('auth', `xAI refused the API key while ${what}.`, { httpStatus: status });
    if (status === 429) return new PresenterVideoError('rate_limited', `xAI is limiting requests while ${what}.`, { httpStatus: status, retryable: true, retryAfterMs: retryAfterMs(headers, body, config.now()) });
    if (status >= 500) return new PresenterVideoError('unavailable', `xAI failed while ${what} (HTTP ${status}).`, { httpStatus: status, retryable: true });
    return new PresenterVideoError('bad_response', `xAI answered HTTP ${status} while ${what}.`, { httpStatus: status, retryable: status === 408 });
  }

  function meterFor(op: GenerationOp): Meter {
    switch (op.type) {
      case 'portrait_candidates':
        return { unit: 'image', quantity: op.count, model: imageModel };
      case 'reference_view':
        // Edits bill the input images as well as the output.
        return { unit: 'image', quantity: 1 + op.sources.length, model: imageModel };
      case 'clip':
        return { unit: 'second', quantity: providerClipSeconds('xai', op.clip.speech, op.clip.durationMs), model: op.identity.models.video };
      default:
        throw new PresenterVideoError('unsupported_op', `xAI does not do the ${op.type.replace('_', ' ')} step; it belongs to Higgsfield.`);
    }
  }

  function build(path: string, body: Record<string, unknown>, record: Record<string, unknown>, op: GenerationOp, prompt: string): PreparedRequest {
    return { v: 1, provider: 'xai', op: op.type, path, query: {}, body, record, requestHash: requestHashOf(path, {}, record), resendable: false, meter: meterFor(op), prompt };
  }

  return {
    id: 'xai',
    label: PRESENTER_VIDEO_LABELS.xai,
    simulated: false,
    capabilities: {
      idempotentSubmit: false,
      webhooks: false,
      billedCostInResult: true,
      lipSync: 'from_prompt',
      presetVoices: true,
      identityTraining: false,
      clipSeconds: { min: 1, max: 15 },
      maxReferenceImages: 14,
      ops: ['portrait_candidates', 'reference_view', 'clip'],
    },

    async prepare(rawOp, ctl) {
      const op = generationOpSchema.parse(rawOp);
      const user = checkUser(ctl.user);
      switch (op.type) {
        case 'portrait_candidates': {
          assertAssembledPrompt(op.prompt, { allowedNames: ctl.allowedNames });
          const body = { model: imageModel, prompt: op.prompt, n: op.count, aspect_ratio: '9:16', resolution: '2k', deferred: true, user };
          return build('/v1/images/generations', body, body, op, op.prompt);
        }
        case 'reference_view': {
          if (op.soul) throw new ValidationError('A Soul ID is a Higgsfield identity; xAI keyframes are edited from the reference images.');
          op.sources.forEach(verifyMediaInput);
          if (op.sources.some((s) => s.mime.startsWith('audio/'))) throw new ValidationError('Reference views are made from images.');
          checkInlineSize(op.sources);
          assertAssembledPrompt(op.prompt, { allowedNames: ctl.allowedNames });
          const common = { model: imageModel, prompt: op.prompt, aspect_ratio: '9:16', resolution: '2k', n: 1, deferred: true, user };
          const single = op.sources.length === 1;
          const body = single ? { ...common, image: { url: dataUri(op.sources[0]!) } } : { ...common, images: op.sources.map((s) => ({ url: dataUri(s) })) };
          const record = single ? { ...common, image: { url: mediaMarker(op.sources[0]!) } } : { ...common, images: op.sources.map((s) => ({ url: mediaMarker(s) })) };
          return build('/v1/images/edits', body, record, op, op.prompt);
        }
        case 'clip': {
          const { identity, clip, inputs } = op;
          if (identity.provider !== 'xai') throw new ValidationError('This presenter look was made with another provider; xAI does not make its clips.');
          if (!/^grok-imagine-video/.test(identity.models.video)) throw new ValidationError(`This presenter look pins ${identity.models.video}, which the xAI adapter does not support.`);
          verifyClipInputs(identity, clip, inputs);
          checkInlineSize([inputs.keyframe, ...inputs.references]);
          let voiceId: string | null = null;
          if (clip.speech === 'lip_sync') {
            if (identity.voice.kind !== 'preset' || identity.voice.provider !== 'xai') throw new ValidationError('This presenter has no xAI voice, so its shots are silent.');
            voiceId = identity.voice.voiceId;
          }
          const prompt = buildClipPrompt({ appearance: identity.appearance, styleLine: identity.styleLine, clip, referenceCount: inputs.references.length });
          assertAssembledPrompt(prompt, { lines: [promptSafe(clip.line, 300)], allowedNames: ctl.allowedNames, lineNames: ctl.lineNames });
          const common = {
            model: identity.models.video,
            prompt,
            ...(voiceId ? { reference_audios: [{ voice_id: voiceId }] } : {}),
            duration: providerClipSeconds('xai', clip.speech, clip.durationMs),
            aspect_ratio: '9:16',
            resolution: '720p',
            user,
          };
          const body = { ...common, image: { url: dataUri(inputs.keyframe) }, reference_images: inputs.references.map((r) => ({ url: dataUri(r) })) };
          const record = { ...common, image: { url: mediaMarker(inputs.keyframe) }, reference_images: inputs.references.map((r) => ({ url: mediaMarker(r) })) };
          return build('/v1/videos/generations', body, record, op, prompt);
        }
        default:
          throw new PresenterVideoError('unsupported_op', `xAI does not do the ${op.type.replace('_', ' ')} step; it belongs to Higgsfield.`);
      }
    },

    async quote(rawOp, quoteOpts): Promise<Quote> {
      const meter = quoteOpts?.prepared?.meter ?? meterFor(generationOpSchema.parse(rawOp));
      const priced = meterMicroUsd(prices, 'xai', meter);
      if (!priced) throw new PresenterVideoError('invalid_request', `There is no xAI price for ${meter.model}. Add one through PRESENTER_VIDEO_PRICE_OVERRIDES.`);
      return buildQuote({
        microUsd: priced.microUsd,
        margin,
        conv: config.cost,
        source: 'published_rate',
        basis: `xAI list price: ${describeMeter(meter, priced.row)}. Reserved with a ${Math.round(margin * 100)} % margin because xAI's pages disagree on resolution pricing; settled on the cost xAI reports.`,
      });
    },

    async submit(req, ctl): Promise<SubmitOutcome> {
      if (req.provider !== 'xai') throw new ValidationError('This request was prepared for another provider.');
      if (!isValidIdempotencyKey(ctl.idempotencyKey)) throw new ValidationError('The idempotency key must be 1–255 visible ASCII characters.');
      if (requestHashOf(req.path, req.query, req.record) !== req.requestHash) throw new ValidationError('The request changed after it was prepared.');
      if (hasMediaMarker(req.body)) throw new ValidationError('A stored xAI request cannot be sent: prepare it again from the operation.');
      let res: Response;
      try {
        res = await doFetch(`${base}${req.path}`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(req.body),
          redirect: 'manual',
          signal: deadline(submitTimeoutMs, ctl.signal),
        });
      } catch (error) {
        if (provedNotSent(error)) return { kind: 'rejected', retryable: true, code: 'network_not_sent', message: 'xAI could not be reached; nothing was sent.' };
        return {
          kind: 'unknown',
          resendSafe: false,
          message: isAbortLike(error) ? 'xAI did not answer in time. The request may exist: it is never sent again.' : 'The connection to xAI broke off. The request may exist: it is never sent again.',
        };
      }
      let answer: HttpAnswer;
      try {
        answer = await readAnswer(res);
      } catch {
        answer = { status: res.status, headers: res.headers, body: null };
        if (res.ok) return { kind: 'unknown', resendSafe: false, message: 'xAI accepted the request but its answer could not be read. It may exist: it is never sent again.' };
      }
      return classifyXaiSubmit(answer, config.now());
    },

    async poll(ref, pollOpts): Promise<PollOutcome> {
      const id = safeRequestId(ref.providerRequestId);
      if (!id) throw new ValidationError('That is not an xAI request id.');
      const video = ref.op === 'clip';
      const answer = await get(video ? `/v1/videos/${id}` : `/v1/images/${id}`, 'checking a generation', pollOpts?.signal);
      if (answer.status === 202) return { kind: 'pending', providerStatus: 'pending' };
      if (answer.status === 404) return { kind: 'failed', code: 'not_found', message: 'xAI no longer has this request.', charged: 'unknown' };
      if (answer.status !== 200) throw readError(answer, 'checking a generation');

      if (video) {
        const parsed = videoPollSchema.safeParse(answer.body);
        if (!parsed.success) throw new PresenterVideoError('bad_response', 'xAI returned a status this app cannot read.', { retryable: true });
        const r = parsed.data;
        const billed = billedOf(r.usage);
        if (r.status === 'pending') return { kind: 'pending', progress: typeof r.progress === 'number' ? r.progress : undefined, providerStatus: 'pending' };
        if (r.status === 'failed') return failureOf(r.error, billed);
        if (r.status === 'expired') return { kind: 'failed', code: 'expired', message: 'xAI expired the request before it finished.', billedMicroUsd: billed, charged: chargedOf(billed) };
        if (r.status !== 'done') return { kind: 'pending', providerStatus: sanitizeCode(r.status) ?? 'unknown' };
        if (r.video?.respect_moderation === false) {
          return { kind: 'moderated', message: "xAI's moderation filtered the video.", billedMicroUsd: billed, charged: chargedOf(billed) };
        }
        const url = httpsUrlOrNull(r.video?.url);
        if (!url) return { kind: 'failed', code: 'no_output', message: 'xAI finished without a video.', billedMicroUsd: billed, charged: chargedOf(billed) };
        return {
          kind: 'succeeded',
          outputs: [{ url, mime: 'video/mp4' }],
          billedMicroUsd: billed,
          model: sanitizeCode(r.model) ?? undefined,
          meta: { durationS: typeof r.video?.duration === 'number' ? r.video.duration : null },
        };
      }

      const parsed = imagePollSchema.safeParse(answer.body);
      if (!parsed.success) throw new PresenterVideoError('bad_response', 'xAI returned a status this app cannot read.', { retryable: true });
      const r = parsed.data;
      const billed = billedOf(r.usage);
      if (r.status === 'failed') return failureOf(r.error, billed);
      if (r.status === 'expired') return { kind: 'failed', code: 'expired', message: 'xAI expired the request before it finished.', billedMicroUsd: billed, charged: chargedOf(billed) };
      if (r.status === 'pending' || (!r.status && !r.data)) return { kind: 'pending', providerStatus: 'pending' };
      if (r.status !== 'done' && !r.data) return { kind: 'pending', providerStatus: sanitizeCode(r.status) ?? 'unknown' };
      const items = r.data ?? [];
      const outputs = items.flatMap((item) => {
        const url = item.respect_moderation === false ? null : httpsUrlOrNull(item.url);
        const mime = typeof item.mime_type === 'string' && /^image\/(png|jpeg|webp)$/.test(item.mime_type) ? item.mime_type : 'image/jpeg';
        return url ? [{ url, mime }] : [];
      });
      if (outputs.length === 0) {
        if (items.some((i) => i.respect_moderation === false)) return { kind: 'moderated', message: "xAI's moderation filtered the image.", billedMicroUsd: billed, charged: chargedOf(billed) };
        return { kind: 'failed', code: 'no_output', message: 'xAI finished without an image.', billedMicroUsd: billed, charged: chargedOf(billed) };
      }
      return { kind: 'succeeded', outputs, billedMicroUsd: billed, meta: { filtered: items.length - outputs.length } };
    },

    async cancel() {
      return 'unsupported';
    },

    async download(output, downloadOpts) {
      const expect = expectedKinds(downloadOpts.op);
      const maxBytes = downloadOpts.op === 'clip' ? (config.maxVideoBytes ?? 200 * 1_048_576) : (config.maxImageBytes ?? 30 * 1_048_576);
      if (output.inline) return inlineOutput(output, expect, maxBytes);
      if (!output.url) throw new PresenterVideoError('download_failed', 'The output has no address.');
      return downloadOutput(output.url, {
        allowHosts: config.downloadHosts ?? XAI_DOWNLOAD_HOSTS,
        maxBytes,
        timeoutMs: config.downloadTimeoutMs ?? 120_000,
        expect,
        signal: downloadOpts.signal,
        fetch: doFetch,
        testOnly: config.testOnly,
      });
    },
  };
}

/* ───────────── speech ───────────── */

export function createXaiVoiceProvider(config: XaiConfig): VoiceProvider {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) throw new PresenterVideoError('auth', 'No xAI API key is configured.');
  const base = (config.baseUrl ?? XAI_BASE_URL).replace(/\/+$/, '');
  const doFetch = config.fetch ?? fetch;
  const prices = config.prices ?? loadPresenterPriceTable();
  const margin = config.reserveMargin ?? loadReserveMargin();
  const auth = { Authorization: `Bearer ${apiKey}` };

  return {
    id: 'xai_tts',
    simulated: false,

    quote(text) {
      const meter: Meter = { unit: 'char', quantity: ttsSafeText(text).length, model: XAI_TTS_MODEL };
      const priced = meterMicroUsd(prices, 'xai', meter);
      if (!priced) throw new PresenterVideoError('invalid_request', 'There is no xAI speech price. Add one through PRESENTER_VIDEO_PRICE_OVERRIDES.');
      return buildQuote({ microUsd: priced.microUsd, margin, conv: config.cost, source: 'published_rate', basis: `xAI speech: ${describeMeter(meter, priced.row)}.` });
    },

    async speak(text, voice, opts = {}) {
      if (voice.provider !== 'xai') throw new ValidationError('Only xAI preset voices are spoken by xAI.');
      const clean = ttsSafeText(text);
      if (!clean || clean.length > 60_000) throw new ValidationError('A spoken line must have 1–60,000 characters.');
      let res: Response;
      try {
        res = await doFetch(`${base}/v1/tts`, {
          method: 'POST',
          redirect: 'manual',
          headers: { ...auth, 'Content-Type': 'application/json', Accept: 'audio/wav' },
          body: JSON.stringify({ text: clean, voice_id: voice.voiceId, language: voice.language, speed: voice.speed, output_format: { codec: 'wav', sample_rate: 48_000 } }),
          signal: deadline(config.ttsTimeoutMs ?? 60_000, opts.signal),
        });
      } catch (error) {
        if (provedNotSent(error)) throw new PresenterVideoError('unavailable', 'xAI could not be reached; nothing was sent.', { retryable: true });
        throw new PresenterVideoError('outcome_unknown', 'xAI speech did not answer in time. It may have been billed: it is not sent again automatically.', { outcomeUnknown: true });
      }
      if (!res.ok) {
        const answer = await readAnswer(res).catch(() => ({ status: res.status, headers: res.headers, body: null }) as HttpAnswer);
        const said = providerMessage(answer.body);
        if (res.status >= 300 && res.status < 400) throw new PresenterVideoError('rejected', `xAI answered the speech request with a redirect (HTTP ${res.status}); it was not followed.`, { httpStatus: res.status });
        if (res.status === 429) throw new PresenterVideoError('rate_limited', 'xAI is limiting speech requests. Nothing was made.', { httpStatus: 429, retryable: true, retryAfterMs: retryAfterMs(res.headers, answer.body, config.now()) });
        if (res.status === 401 || res.status === 403) throw new PresenterVideoError('auth', 'xAI refused the API key.', { httpStatus: res.status });
        if (res.status >= 400 && res.status < 500) throw new PresenterVideoError('invalid_request', said ? `xAI refused the speech request: ${said}` : `xAI refused the speech request (HTTP ${res.status}).`, { httpStatus: res.status });
        throw new PresenterVideoError('outcome_unknown', `xAI speech failed (HTTP ${res.status}). It may have been billed: it is not sent again automatically.`, { httpStatus: res.status, outcomeUnknown: true });
      }
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > 50 * 1_048_576) {
        await res.body?.cancel().catch(() => undefined);
        throw new PresenterVideoError('bad_response', 'xAI returned more speech audio than one line can need.');
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > 50 * 1_048_576 || !isWav(bytes)) throw new PresenterVideoError('bad_response', 'xAI returned speech that is not a WAV file.');
      let info;
      try {
        info = parseWav(bytes);
      } catch {
        throw new PresenterVideoError('bad_response', 'xAI returned a WAV file that cannot be read.');
      }
      if (info.sampleRate !== 48_000) throw new PresenterVideoError('bad_response', `xAI returned speech at ${info.sampleRate} Hz instead of 48 kHz.`);
      return { wav48k: bytes, durationMs: info.durationMs, sha256: sha256Hex(bytes), text: clean };
    },

    async listVoices(opts = {}): Promise<VoiceOption[]> {
      let answer: HttpAnswer;
      try {
        const res = await doFetch(`${base}/v1/tts/voices`, { method: 'GET', headers: { ...auth, Accept: 'application/json' }, redirect: 'manual', signal: deadline(config.timeoutMs ?? 30_000, opts.signal) });
        answer = await readAnswer(res);
      } catch (error) {
        throw readFailure(error, 'The xAI voice list', opts.signal);
      }
      if (answer.status === 401 || answer.status === 403) throw new PresenterVideoError('auth', 'xAI refused the API key.', { httpStatus: answer.status });
      if (answer.status !== 200) throw new PresenterVideoError('unavailable', `xAI answered HTTP ${answer.status} for the voice list.`, { httpStatus: answer.status, retryable: true });
      const parsed = voicesSchema.safeParse(answer.body);
      if (!parsed.success) throw new PresenterVideoError('bad_response', 'xAI returned a voice list this app cannot read.');
      return parsed.data.voices.flatMap((v) => {
        const voiceId = sanitizeCode(v.voice_id);
        if (!voiceId || !/^[A-Za-z0-9_-]{1,64}$/.test(voiceId)) return [];
        const description = sanitizeMessage(v.description ?? undefined);
        return [{ voiceId, name: sanitizeMessage(v.name) ?? voiceId, ...(description ? { description } : {}) }];
      });
    },
  };
}
