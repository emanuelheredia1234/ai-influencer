/**
 * Presenter video simulator (presenter-video design §9): the only provider in demo workspaces,
 * and the one offered when no Higgsfield or xAI key is set. Its results are simulated, and a
 * render that contains them can never be published.
 *
 * - Durable state in `simulator_records` (provider `presenter_video`), keyed by a request id
 *   derived from the idempotency key: insert-or-find makes it idempotent like Higgsfield (the
 *   same key and body return the same request; a changed body is refused). Nothing in memory.
 * - The timeline comes from the injected clock: queued for 1 s, in progress until 4 s, then
 *   finished. Polling code gets exercised exactly as with a real provider.
 * - Outputs are deterministic: stills drawn with the canvas (a plain silhouette in colours
 *   derived from the description or the chosen face, in the framing or view asked for, and the
 *   banner "SIMULATED AI PRESENTER — not for publishing"); clips made from the approved keyframe
 *   they are given (cropped to 9:16, the banner and a note drawn over it, a slow push-in when the
 *   shot asks for one), encoded with FFmpeg (the composed still when FFmpeg is missing), so frame
 *   0 of every clip is its keyframe as on a live service; speech as a WAV of silence with a soft
 *   tick per word.
 * - A clip's keyframe is kept in `simulator_records` (kind `input`, by sha256) when the request
 *   is prepared, the way Higgsfield keeps an uploaded input, so the result can be made from it.
 * - Cost: a shadow price table (xAI's rates), settled as `modeled`, never `billed`.
 * - Failure injection for tests only (`op.simulate`, or `scriptPresenterSimulator`).
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { sha256Hex } from '@/lib/crypto';
import { ValidationError } from '@/lib/errors';
import type { Ctx } from '@/server/core';
import { FONT_DISPLAY, FONT_FACES, FONT_SANS } from '@/server/media/fonts';
import { fontsDir } from '@/server/media/paths';
import { detectFfmpeg } from '@/server/media/video/ffmpeg';
import { insertSimIfAbsent, readSim, updateSim } from '../payments/sim-store';
import { inlineOutput } from './download';
import { assertAssembledPrompt } from './guard';
import { isValidIdempotencyKey, providerClipSeconds, requestHashOf, settingsHash } from './identity';
import { buildQuote, describeMeter, loadPresenterPriceTable, loadReserveMargin, meterMicroUsd, type CostConversion, type PresenterPriceRow } from './prices';
import { buildClipPrompt, promptSafe, ttsSafeText } from './prompt';
import { verifyClipInputs, verifyMediaInput } from './inputs';
import {
  GENERATION_OP_TYPES,
  PRESENTER_VIDEO_LABELS,
  SIMULATED_OUTCOMES,
  generationOpSchema,
  testHooksAllowed,
  type Framing,
  type GenerationOp,
  type Meter,
  type PollOutcome,
  type PollOutput,
  type PreparedRequest,
  type PresenterVideoProvider,
  type PresetVoice,
  type Quote,
  type SimulatedOutcome,
  type SubmitOutcome,
  type VoiceProvider,
} from './types';
import { simulatedSpeechWav } from './wav';

const execFileAsync = promisify(execFile);

export const PRESENTER_SIMULATOR = 'presenter_video';
export const SIMULATED_BANNER = 'SIMULATED AI PRESENTER — not for publishing';
export const SIMULATOR_MODELS = { image: 'sim-image-1', video: 'sim-video-1', sheet: 'sim-sheet-1', training: 'sim-training-1', tts: 'sim-tts-1' } as const;

const QUEUED_MS = 1_000;
const DONE_MS = 4_000;
const SLOW_MS = 60 * 60_000;
const CLIP_WIDTH = 720;
const CLIP_HEIGHT = 1_280;
const CLIP_FPS = 24;
const MAX_OUTPUT_BYTES = 50 * 1_048_576;

const simRequestSchema = z.object({
  v: z.literal(1),
  requestId: z.string(),
  idempotencyKey: z.string(),
  op: z.enum(GENERATION_OP_TYPES),
  requestHash: z.string(),
  createdAt: z.string(),
  simulate: z.enum(SIMULATED_OUTCOMES).nullable(),
  cancelledAt: z.string().nullable(),
  forgottenAt: z.string().nullable(),
  record: z.record(z.string(), z.unknown()),
});
type SimRequest = z.infer<typeof simRequestSchema>;

export interface PresenterSimulatorOptions {
  cost: CostConversion;
  prices?: readonly PresenterPriceRow[];
  reserveMargin?: number;
  /** FFmpeg binary for clips; default as the renderer finds it. */
  ffmpegPath?: string;
  /** Return stills instead of encoding clips (tests that do not need FFmpeg). */
  stillClips?: boolean;
}

/* ───────────── drawing ───────────── */

let fontsReady = false;

async function canvasModule() {
  const canvas = await import('@napi-rs/canvas');
  if (!fontsReady) {
    const known = new Map(canvas.GlobalFonts.families.map((f) => [f.family, new Set(f.styles.map((s) => Number(s.weight)))]));
    for (const face of FONT_FACES) {
      if ((face.alias !== FONT_DISPLAY && face.alias !== FONT_SANS) || known.get(face.alias)?.has(face.weight)) continue;
      canvas.GlobalFonts.registerFromPath(path.join(fontsDir(), face.file), face.alias, { weight: face.weight, style: 'normal' });
    }
    fontsReady = true;
  }
  return canvas;
}

interface StillSpec {
  /** Hex seed: colours come from it. */
  seed: string;
  /** A framing, a three-quarter side view, or a character sheet (a close-up and a full figure). */
  framing: Framing | 'side' | 'sheet';
  width: number;
  height: number;
  variant: number;
  /** Small text under the banner (what this still stands for). */
  note: string;
}

type Ctx2d = ReturnType<ReturnType<Awaited<ReturnType<typeof canvasModule>>['createCanvas']>['getContext']>;

/** The red band "SIMULATED AI PRESENTER — not for publishing", between the face and the caption area. */
function drawBanner(g: Ctx2d, w: number, h: number, note: string): void {
  const bandY = h * 0.58;
  const bandH = Math.round(Math.min(w, h) * 0.22);
  g.fillStyle = 'rgba(160, 20, 40, 0.9)';
  g.fillRect(0, bandY, w, bandH);
  g.fillStyle = '#ffffff';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const big = Math.round(bandH * 0.24);
  g.font = `700 ${big}px "${FONT_DISPLAY}"`;
  g.fillText('SIMULATED AI PRESENTER', w / 2, bandY + bandH * 0.28, w * 0.92);
  g.font = `500 ${Math.round(big * 0.62)}px "${FONT_SANS}"`;
  g.fillText('not for publishing', w / 2, bandY + bandH * 0.58, w * 0.92);
  g.font = `500 ${Math.round(big * 0.42)}px "${FONT_SANS}"`;
  g.fillStyle = 'rgba(255, 255, 255, 0.85)';
  g.fillText(note.slice(0, 80), w / 2, bandY + bandH * 0.84, w * 0.92);
}

/**
 * A plainly fake presenter: flat silhouette, colours from the seed, the framing (or a side view)
 * asked for, and the banner. The same spec always draws the same pixels.
 */
export async function drawSimulatedStill(spec: StillSpec): Promise<Uint8Array> {
  const { createCanvas } = await canvasModule();
  const { width: w, height: h } = spec;
  const canvas = createCanvas(w, h);
  const g = canvas.getContext('2d');
  const hue = (parseInt(spec.seed.slice(0, 4), 16) + spec.variant * 29) % 360;
  const bg = g.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, `hsl(${hue}, 32%, 24%)`);
  bg.addColorStop(1, `hsl(${(hue + 40) % 360}, 28%, 40%)`);
  g.fillStyle = bg;
  g.fillRect(0, 0, w, h);

  const figures: { cx: number; framing: Framing | 'side' }[] = spec.framing === 'sheet' ? [{ cx: w * 0.3, framing: 'close_up' }, { cx: w * 0.72, framing: 'medium_wide' }] : [{ cx: w / 2, framing: spec.framing }];
  const unit = Math.min(w / (spec.framing === 'sheet' ? 2 : 1), h * 0.5625);
  for (const fig of figures) {
    const side = fig.framing === 'side';
    const scale = fig.framing === 'close_up' || side ? 0.26 : fig.framing === 'medium' ? 0.17 : 0.11;
    const r = unit * scale;
    const cy = h * (fig.framing === 'close_up' || side ? 0.4 : fig.framing === 'medium' ? 0.33 : 0.27);
    // A side view turns the head and the shoulders: the face moves to one side, the hair shows behind it.
    const headX = side ? fig.cx - r * 0.55 : fig.cx;
    g.fillStyle = `hsl(${hue}, 12%, 72%)`;
    g.beginPath();
    if (side) g.ellipse(headX, cy, r * 0.82, r, 0, 0, Math.PI * 2);
    else g.arc(headX, cy, r, 0, Math.PI * 2);
    g.fill();
    if (side) {
      // The nose in profile, and the hair over the back of the head.
      g.beginPath();
      g.moveTo(headX - r * 0.78, cy - r * 0.15);
      g.lineTo(headX - r * 1.02, cy + r * 0.12);
      g.lineTo(headX - r * 0.76, cy + r * 0.2);
      g.closePath();
      g.fill();
      g.fillStyle = `hsl(${(hue + 180) % 360}, 30%, 18%)`;
      g.beginPath();
      g.ellipse(headX + r * 0.3, cy - r * 0.18, r * 0.62, r * 0.9, 0.2, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = `hsl(${hue}, 12%, 72%)`;
    }
    // Shoulders and body: a rounded block below the head (narrower and turned in a side view).
    const top = cy + r * 1.15;
    const half = r * (fig.framing === 'medium_wide' ? 1.5 : side ? 1.45 : 2.1);
    const bodyX = side ? fig.cx + r * 0.25 : fig.cx;
    g.beginPath();
    g.moveTo(bodyX - half, h);
    g.lineTo(bodyX - half, top + r * 0.8);
    g.quadraticCurveTo(bodyX - half, top, bodyX - half + r * 0.8, top);
    g.lineTo(bodyX + half - r * 0.8, top);
    g.quadraticCurveTo(bodyX + half, top, bodyX + half, top + r * 0.8);
    g.lineTo(bodyX + half, h);
    g.closePath();
    g.fill();
  }

  drawBanner(g, w, h, spec.note);
  return new Uint8Array(await canvas.encode('png'));
}

/**
 * The first frame of a simulated clip: the approved keyframe, scaled to cover the 9:16 frame and
 * cropped evenly (as the renderer does), with the banner and a note drawn over it. The same
 * keyframe always gives the same pixels.
 */
async function drawFromKeyframe(keyframe: Uint8Array, spec: { width: number; height: number; note: string }): Promise<Uint8Array> {
  const { createCanvas, loadImage } = await canvasModule();
  const image = await loadImage(Buffer.from(keyframe));
  const { width: w, height: h } = spec;
  const canvas = createCanvas(w, h);
  const g = canvas.getContext('2d');
  const scale = Math.max(w / image.width, h / image.height);
  const dw = image.width * scale;
  const dh = image.height * scale;
  g.drawImage(image, (w - dw) / 2, (h - dh) / 2, dw, dh);
  drawBanner(g, w, h, spec.note);
  return new Uint8Array(await canvas.encode('png'));
}

/** A short H.264/AAC clip from a still (a slow push-in, or a still camera) and a WAV, or silence. Deterministic. */
async function encodeSimulatedClip(input: { still: Uint8Array; wav: Uint8Array | null; seconds: number; pushIn: boolean; ffmpegPath: string; signal?: AbortSignal }): Promise<Uint8Array> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'presenter-sim-'));
  try {
    const stillFile = path.join(dir, 'still.png');
    const wavFile = path.join(dir, 'voice.wav');
    const outFile = path.join(dir, 'clip.mp4');
    await writeFile(stillFile, input.still);
    if (input.wav) await writeFile(wavFile, input.wav);
    const seconds = String(input.seconds);
    const frames = input.seconds * CLIP_FPS;
    const motion = input.pushIn
      ? `zoompan=z='1+0.06*on/${frames}':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${CLIP_WIDTH}x${CLIP_HEIGHT}:fps=${CLIP_FPS}`
      : `fps=${CLIP_FPS}`;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-loop', '1', '-framerate', String(CLIP_FPS), '-i', stillFile,
      ...(input.wav ? ['-i', wavFile] : ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000']),
      '-filter_complex',
      `[0:v]scale=${CLIP_WIDTH}:${CLIP_HEIGHT},${motion},format=yuv420p[v];[1:a]aresample=48000,apad[a]`,
      '-map', '[v]', '-map', '[a]', '-t', seconds,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p', '-threads', '1',
      '-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2',
      '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact', '-map_metadata', '-1', '-movflags', '+faststart',
      outFile,
    ];
    await execFileAsync(input.ffmpegPath, args, { timeout: 120_000, maxBuffer: 4 << 20, signal: input.signal });
    return new Uint8Array(await readFile(outFile));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

/* ───────────── requests ───────────── */

function simulatorMeter(op: GenerationOp): Meter {
  switch (op.type) {
    case 'portrait_candidates':
      return { unit: 'image', quantity: op.count, model: SIMULATOR_MODELS.image };
    case 'identity_sheet':
      return { unit: 'request', quantity: 1, model: SIMULATOR_MODELS.sheet };
    case 'portrait_set':
      return { unit: 'image', quantity: op.batch, model: SIMULATOR_MODELS.image };
    case 'reference_view':
      // Mirrors xAI edits, which bill the input images as well as the output.
      return { unit: 'image', quantity: 1 + op.sources.length, model: SIMULATOR_MODELS.image };
    case 'identity_training':
      return { unit: 'request', quantity: 1, model: SIMULATOR_MODELS.training };
    case 'clip':
      return { unit: 'second', quantity: providerClipSeconds('simulator', op.clip.speech, op.clip.durationMs), model: SIMULATOR_MODELS.video };
  }
}

const ref = (m: { assetId: string; sha256: string }) => ({ assetId: m.assetId, sha256: m.sha256 });

function requestIdFor(ctx: Ctx, idempotencyKey: string): string {
  return `sim_${sha256Hex(`${ctx.workspaceId}:${idempotencyKey}`).slice(0, 16)}`;
}

async function takeScript(ctx: Ctx): Promise<SimulatedOutcome | null> {
  if (!testHooksAllowed()) return null;
  return updateSim(ctx, PRESENTER_SIMULATOR, 'script', 'next', (current) => {
    const next = z.object({ next: z.enum(SIMULATED_OUTCOMES).nullable() }).safeParse(current);
    const outcome = next.success ? next.data.next : null;
    return { data: outcome ? { next: null } : null, result: outcome };
  });
}

/**
 * Test runs only: the next accepted request ends with `outcome`. Lets domain tests drive every
 * branch of the generation job without building ops by hand.
 */
export async function scriptPresenterSimulator(ctx: Ctx, outcome: SimulatedOutcome | null): Promise<void> {
  if (!testHooksAllowed()) throw new Error('The presenter simulator can only be scripted in a test run.');
  await updateSim(ctx, PRESENTER_SIMULATOR, 'script', 'next', () => ({ data: { next: outcome }, result: undefined }));
}

async function loadRequest(ctx: Ctx, requestId: string): Promise<SimRequest | null> {
  const data = await readSim(ctx, PRESENTER_SIMULATOR, 'request', requestId);
  if (!data) return null;
  const parsed = simRequestSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function framingOf(value: unknown): Framing {
  return value === 'medium' || value === 'medium_wide' ? value : 'close_up';
}

/** The still a reference view request asks for: its framing, or the side view. */
function viewStillOf(value: unknown): Framing | 'side' {
  return value === 'side' ? 'side' : framingOf(value);
}

/** Inputs kept for results made later (clip keyframes), by sha256. */
const INPUT_KIND = 'input';
const MAX_KEPT_INPUT_BYTES = 8 * 1_048_576;

async function keepInput(ctx: Ctx, input: { sha256: string; mime: string; bytes: Uint8Array }): Promise<void> {
  if (input.bytes.byteLength > MAX_KEPT_INPUT_BYTES) throw new ValidationError('The keyframe is too large for the simulator (over 8 MB).');
  await insertSimIfAbsent(ctx, PRESENTER_SIMULATOR, INPUT_KIND, input.sha256, { mime: input.mime, b64: Buffer.from(input.bytes).toString('base64') });
}

/** A kept input whose bytes still match its sha256, or null. */
async function keptInput(ctx: Ctx, sha256: string): Promise<Uint8Array | null> {
  const data = await readSim(ctx, PRESENTER_SIMULATOR, INPUT_KIND, sha256);
  if (!data || typeof data.b64 !== 'string') return null;
  const bytes = new Uint8Array(Buffer.from(data.b64, 'base64'));
  return sha256Hex(bytes) === sha256 ? bytes : null;
}

export function createPresenterSimulator(ctx: Ctx, opts: PresenterSimulatorOptions): PresenterVideoProvider {
  const prices = opts.prices ?? loadPresenterPriceTable();
  const margin = opts.reserveMargin ?? loadReserveMargin();

  function quoteMeter(meter: Meter): Quote {
    const priced = meterMicroUsd(prices, 'simulator', meter);
    if (!priced) throw new ValidationError(`The simulator has no shadow price for ${meter.model}.`);
    return buildQuote({
      microUsd: priced.microUsd,
      margin,
      conv: opts.cost,
      source: 'simulated',
      basis: `Simulated: ${describeMeter(meter, priced.row)}, plus a ${Math.round(margin * 100)} % margin. Nothing is billed; the cost is modeled.`,
    });
  }

  async function outputsFor(req: SimRequest, signal?: AbortSignal): Promise<{ outputs: PollOutput[]; meta: Record<string, unknown> }> {
    const r = req.record;
    const seed = str(r.seed, sha256Hex(req.requestId));
    const note = (label: string) => `${label} · ${req.requestId}`;
    switch (req.op) {
      case 'portrait_candidates':
      case 'portrait_set': {
        const count = num(r.count, 1);
        const outputs: PollOutput[] = [];
        for (let i = 0; i < count; i++) {
          outputs.push({ inline: await drawSimulatedStill({ seed, framing: 'close_up', width: 1080, height: 1920, variant: i, note: note(`portrait ${i + 1} of ${count}`) }), mime: 'image/png' });
        }
        return { outputs, meta: {} };
      }
      case 'identity_sheet':
        return { outputs: [{ inline: await drawSimulatedStill({ seed, framing: 'sheet', width: 1920, height: 1080, variant: 0, note: note('character sheet') }), mime: 'image/png' }], meta: {} };
      case 'reference_view': {
        // Every view of one face shares its seed and variant: the close-up and the medium keyframe
        // are the same person in two framings, the side view the same person turned.
        const view = viewStillOf(r.view);
        const label = view === 'side' ? 'side view' : `${view.replace('_', ' ')} keyframe`;
        return { outputs: [{ inline: await drawSimulatedStill({ seed, framing: view, width: 1080, height: 1920, variant: 1, note: note(label) }), mime: 'image/png' }], meta: {} };
      }
      case 'identity_training':
        return { outputs: [], meta: { customReferenceId: `simref-${req.requestId.slice(4)}` } };
      case 'clip': {
        const framing = framingOf(r.framing);
        const label = note(`${framing.replace('_', ' ')} · ${str(r.action)}`);
        // Made from the approved keyframe it was given, as a live service starts on it.
        const keyframeSha = typeof (r.keyframe as { sha256?: unknown } | undefined)?.sha256 === 'string' ? (r.keyframe as { sha256: string }).sha256 : null;
        const keyframe = keyframeSha ? await keptInput(ctx, keyframeSha) : null;
        const still = keyframe
          ? await drawFromKeyframe(keyframe, { width: 1080, height: 1920, note: label })
          : await drawSimulatedStill({ seed, framing, width: 1080, height: 1920, variant: 0, note: label });
        const ffmpeg = opts.stillClips ? null : await detectFfmpeg(opts.ffmpegPath);
        if (!ffmpeg?.ok) {
          return { outputs: [{ inline: still, mime: 'image/png' }], meta: { fallback: 'still', reason: opts.stillClips ? 'stills requested' : 'FFmpeg is not available', fromKeyframe: Boolean(keyframe) } };
        }
        const wav = r.speech === 'lip_sync' ? simulatedSpeechWav(str(r.line)).wav : null;
        const mp4 = await encodeSimulatedClip({ still, wav, seconds: num(r.seconds, 4), pushIn: r.camera === 'slow_push_in', ffmpegPath: ffmpeg.path, signal });
        return { outputs: [{ inline: mp4, mime: 'video/mp4' }], meta: { seconds: num(r.seconds, 4), fromKeyframe: Boolean(keyframe) } };
      }
    }
  }

  return {
    id: 'simulator',
    label: PRESENTER_VIDEO_LABELS.simulator,
    simulated: true,
    capabilities: {
      idempotentSubmit: true,
      webhooks: false,
      billedCostInResult: false,
      lipSync: 'from_prompt',
      presetVoices: true,
      identityTraining: true,
      clipSeconds: { min: 1, max: 15 },
      maxReferenceImages: 14,
      ops: GENERATION_OP_TYPES,
    },

    async prepare(rawOp, ctl) {
      const op = generationOpSchema.parse(rawOp);
      const simulate = testHooksAllowed() ? (op.simulate ?? null) : null;
      let record: Record<string, unknown>;
      let prompt: string | undefined;
      switch (op.type) {
        case 'portrait_candidates':
          prompt = op.prompt;
          record = { model: SIMULATOR_MODELS.image, prompt: op.prompt, count: op.count, seed: sha256Hex(op.prompt) };
          break;
        case 'identity_sheet':
          prompt = op.brief;
          record = { model: SIMULATOR_MODELS.sheet, brief: op.brief, selection: op.selection, seed: sha256Hex(`${op.brief}:${op.seed}`) };
          break;
        case 'portrait_set':
          verifyMediaInput(op.source);
          prompt = op.prompt;
          record = { model: SIMULATOR_MODELS.image, prompt: op.prompt, count: op.batch, source: ref(op.source), seed: sha256Hex(`${op.source.sha256}:${op.seed}`) };
          break;
        case 'reference_view':
          op.sources.forEach(verifyMediaInput);
          prompt = op.prompt;
          // Seeded by the face (the front), drawn in the view asked for.
          record = { model: SIMULATOR_MODELS.image, prompt: op.prompt, sources: op.sources.map(ref), seed: sha256Hex(op.sources[0]!.sha256), soul: op.soul ?? null, view: op.view ?? null };
          break;
        case 'identity_training':
          op.images.forEach(verifyMediaInput);
          record = { model: SIMULATOR_MODELS.training, name: op.name, images: op.images.map(ref) };
          break;
        case 'clip': {
          const { identity, clip, inputs } = op;
          if (identity.provider !== 'simulator') throw new ValidationError('This presenter look belongs to another provider; the simulator does not make its clips.');
          verifyClipInputs(identity, clip, inputs);
          if (clip.speech === 'lip_sync' && identity.voice.kind !== 'preset') throw new ValidationError('This presenter has no voice, so its shots are silent.');
          // Kept like an upload, so the result can start on the keyframe.
          await keepInput(ctx, inputs.keyframe);
          prompt = buildClipPrompt({ appearance: identity.appearance, styleLine: identity.styleLine, clip, referenceCount: inputs.references.length });
          assertAssembledPrompt(prompt, { lines: [promptSafe(clip.line, 300)], allowedNames: ctl.allowedNames, lineNames: ctl.lineNames });
          record = {
            model: identity.models.video,
            prompt,
            line: clip.line,
            speech: clip.speech,
            framing: clip.framing,
            camera: clip.camera,
            action: clip.action,
            durationMs: clip.durationMs,
            seconds: providerClipSeconds('simulator', clip.speech, clip.durationMs),
            seed: sha256Hex(`appearance:${identity.appearance}`),
            settingsHash: settingsHash(identity),
            voice: identity.voice.kind === 'preset' ? identity.voice.voiceId : null,
            keyframe: ref(inputs.keyframe),
            references: inputs.references.map(ref),
          };
          break;
        }
      }
      if (prompt !== undefined && op.type !== 'clip') assertAssembledPrompt(prompt, { allowedNames: ctl.allowedNames });
      if (simulate) record.simulate = simulate;
      const path = `/simulator/${op.type}`;
      return {
        v: 1,
        provider: 'simulator',
        op: op.type,
        path,
        query: {},
        body: record,
        record,
        requestHash: requestHashOf(path, {}, record),
        resendable: true,
        meter: simulatorMeter(op),
        ...(prompt !== undefined ? { prompt } : {}),
      } satisfies PreparedRequest;
    },

    async quote(rawOp, quoteOpts) {
      const meter = quoteOpts?.prepared?.meter ?? simulatorMeter(generationOpSchema.parse(rawOp));
      return quoteMeter(meter);
    },

    async submit(req, ctl): Promise<SubmitOutcome> {
      if (!isValidIdempotencyKey(ctl.idempotencyKey)) throw new ValidationError('The idempotency key must be 1–255 visible ASCII characters.');
      if (requestHashOf(req.path, req.query, req.record) !== req.requestHash) throw new ValidationError('The request changed after it was prepared.');
      const requestId = requestIdFor(ctx, ctl.idempotencyKey);
      // Like Higgsfield: the key was taken by an accepted request with another body, which may be running.
      const mismatch: SubmitOutcome = { kind: 'unknown', resendSafe: false, code: 'idempotency_mismatch', message: 'This idempotency key was already used with a different request, which may be running. It is never sent again.' };
      const existing = await loadRequest(ctx, requestId);
      if (existing) {
        if (existing.requestHash !== req.requestHash) return mismatch;
        return { kind: 'accepted', providerRequestId: requestId, meta: { replay: true, simulated: true } };
      }
      const recorded = SIMULATED_OUTCOMES.find((o) => o === req.record.simulate) ?? null;
      const simulate = testHooksAllowed() ? (recorded ?? (await takeScript(ctx))) : null;
      if (simulate === 'reject') return { kind: 'rejected', retryable: false, code: 'simulated_rejection', message: 'The simulator refused the request (test).' };
      if (simulate === 'busy') return { kind: 'rejected', retryable: true, retryAfterMs: 5_000, code: 'simulated_queue_full', message: 'The simulator queue is full (test).' };
      const data: SimRequest = {
        v: 1,
        requestId,
        idempotencyKey: ctl.idempotencyKey,
        op: req.op,
        requestHash: req.requestHash,
        createdAt: ctx.now().toISOString(),
        simulate,
        cancelledAt: null,
        forgottenAt: null,
        record: req.record,
      };
      const { data: stored, created } = await insertSimIfAbsent(ctx, PRESENTER_SIMULATOR, 'request', requestId, data);
      const row = simRequestSchema.parse(stored);
      if (row.requestHash !== req.requestHash) return mismatch;
      if (created && row.simulate === 'unknown') return { kind: 'unknown', message: 'The simulator accepted the request but the answer was lost (test).', resendSafe: true };
      return { kind: 'accepted', providerRequestId: requestId, meta: { replay: !created, simulated: true } };
    },

    async poll(pollRef, pollOpts): Promise<PollOutcome> {
      const req = await loadRequest(ctx, pollRef.providerRequestId);
      if (!req) return { kind: 'failed', code: 'not_found', message: 'The simulator has no such request.', charged: 'no' };
      if (req.cancelledAt) return { kind: 'cancelled' };
      const elapsed = ctx.now().getTime() - Date.parse(req.createdAt);
      const doneAt = req.simulate === 'slow' ? SLOW_MS : DONE_MS;
      if (elapsed < QUEUED_MS) return { kind: 'pending', progress: 0, providerStatus: 'queued' };
      if (elapsed < doneAt) return { kind: 'pending', progress: Math.min(99, Math.round(((elapsed - QUEUED_MS) / (doneAt - QUEUED_MS)) * 100)), providerStatus: 'in_progress' };
      if (req.simulate === 'fail') return { kind: 'failed', code: 'simulated_failure', message: 'The simulated generation failed (test).', charged: 'no' };
      if (req.simulate === 'moderated') return { kind: 'moderated', message: 'The simulated generation was stopped by moderation (test).', charged: 'no' };
      const { outputs, meta } = await outputsFor(req, pollOpts?.signal);
      return { kind: 'succeeded', outputs, model: str(req.record.model), meta: { ...meta, simulated: true, providerStatus: 'completed' } };
    },

    async cancel(pollRef) {
      return updateSim(ctx, PRESENTER_SIMULATOR, 'request', pollRef.providerRequestId, (current) => {
        const parsed = simRequestSchema.safeParse(current);
        if (!parsed.success) return { data: null, result: 'too_late' as const };
        const req = parsed.data;
        if (req.cancelledAt) return { data: null, result: 'cancelled' as const };
        if (ctx.now().getTime() - Date.parse(req.createdAt) >= QUEUED_MS) return { data: null, result: 'too_late' as const };
        return { data: { ...req, cancelledAt: ctx.now().toISOString() }, result: 'cancelled' as const };
      });
    },

    async forget(pollRef) {
      await updateSim(ctx, PRESENTER_SIMULATOR, 'request', pollRef.providerRequestId, (current) => {
        const parsed = simRequestSchema.safeParse(current);
        if (!parsed.success || parsed.data.forgottenAt) return { data: null, result: undefined };
        return { data: { ...parsed.data, forgottenAt: ctx.now().toISOString() }, result: undefined };
      });
    },

    async download(output, downloadOpts) {
      // A clip falls back to a still when FFmpeg is missing (documented above).
      return inlineOutput(output, downloadOpts.op === 'clip' ? ['mp4', 'png'] : ['png', 'jpeg', 'webp'], MAX_OUTPUT_BYTES);
    },
  };
}

/* ───────────── voice ───────────── */

export const SIMULATED_VOICES = [
  { voiceId: 'sim-calm', name: 'Simulated calm voice', description: 'A tick per word over silence. Not a real voice.' },
  { voiceId: 'sim-bright', name: 'Simulated bright voice', description: 'A tick per word over silence. Not a real voice.' },
] as const;

export function createSimulatedVoiceProvider(opts: { cost: CostConversion; prices?: readonly PresenterPriceRow[]; reserveMargin?: number }): VoiceProvider {
  const prices = opts.prices ?? loadPresenterPriceTable();
  const margin = opts.reserveMargin ?? loadReserveMargin();
  return {
    id: 'simulator',
    simulated: true,
    quote(text) {
      const meter: Meter = { unit: 'char', quantity: ttsSafeText(text).length, model: SIMULATOR_MODELS.tts };
      const priced = meterMicroUsd(prices, 'simulator', meter);
      if (!priced) throw new ValidationError('The simulator has no shadow price for speech.');
      return buildQuote({ microUsd: priced.microUsd, margin, conv: opts.cost, source: 'simulated', basis: `Simulated speech: ${describeMeter(meter, priced.row)}. Nothing is billed.` });
    },
    async speak(text, voice: PresetVoice) {
      if (voice.provider !== 'simulator') throw new ValidationError('The simulated voice only speaks for simulated presenters.');
      const clean = ttsSafeText(text);
      if (!clean) throw new ValidationError('There is nothing to say.');
      const spoken = simulatedSpeechWav(clean);
      return { wav48k: spoken.wav, durationMs: spoken.durationMs, sha256: spoken.sha256, text: clean };
    },
    async listVoices() {
      return SIMULATED_VOICES.map((v) => ({ ...v }));
    },
  };
}
