/**
 * Prompt templates for presenter stills and clips (presenter-video design §7, §8.3).
 *
 * Every prompt is a fixed, versioned template filled with the approved appearance and style
 * line, enumerated framing / camera / action words and, for talking clips, the approved line.
 * Nothing else is free text. The templates' sha256 goes into the identity's settings hash, so
 * changing a template changes every clip key (and reuse stops, as it must).
 *
 * User text is flattened before it goes in: normalised as the guard reads it (`guardText`: NFKC,
 * no zero-width or other invisible characters, lookalike letters mapped), no control characters,
 * no angle brackets (they could fake `<IMAGE_n>` / `<AUDIO_n>` reference tags), no straight
 * double quotes (the spoken line is quoted), bounded length. Templates stay long on purpose:
 * Soul 2 auto-enhances short prompts even with `enhance_prompt: false`.
 */
import { sha256Hex } from '@/lib/crypto';
import { guardText } from './normalize';
import type { Action, Camera, ClipSpec, Framing } from './types';

export const PROMPT_TEMPLATE_VERSION = 'presenter-prompts.v1';

export const FRAMING_TEXT: Record<Framing, string> = {
  close_up: 'close-up framing of the head and shoulders',
  medium: 'medium framing from the waist up',
  medium_wide: 'medium-wide framing from the knees up',
};

export const CAMERA_TEXT: Record<Camera, string> = {
  static: 'static camera on a tripod',
  slow_push_in: 'the camera pushes in very slowly',
};

export const ACTION_TEXT: Record<Action, string> = {
  talks_to_camera: 'The presenter looks into the camera with a calm, friendly expression and small natural head movement',
  nods: 'The presenter looks into the camera and nods once, gently',
  gestures_down: 'The presenter looks into the camera and points down once, toward the lower part of the frame',
  smiles: 'The presenter looks into the camera and smiles warmly',
};

const CLIP_TEMPLATE =
  '{first} The presenter is the same adult person as in {refs}: {appearance}.\n' +
  '{styleLine}. Vertical 9:16 shot, {framing}, {camera}, subject centered, the lower third of the frame free.\n' +
  '{action}. {speech}\n' +
  'No on-screen text, no captions, no logos, no products, no screens, no other people, no music.';
const SPEECH_LIP_SYNC = 'The presenter looks into the camera and says, with the voice of <AUDIO_0>, calmly and clearly: "{line}"';
const SPEECH_SILENT = 'The presenter does not speak.';
const WAN_TEMPLATE = 'The presenter from the image speaks to the camera with natural lip movement matching the audio, small head movement, {camera}. No text, logos or products.';
export const WAN_NEGATIVE_PROMPT = 'text, subtitles, watermark, logo, extra people, distorted face';
const KLING_TEMPLATE = '{action}, {camera}. The presenter does not speak. Keep the same face, hair, clothes and light as the image. No text, logos or products.';
const PORTRAIT_TEMPLATE =
  'Photorealistic vertical 9:16 portrait photo of one invented, fictional adult presenter: {appearance}. {styleLine}. ' +
  'Front view, head and shoulders, looking straight into the camera, relaxed neutral expression, soft even light. ' +
  'One person only. No text, no logos, no products, no screens.';
const SIDE_VIEW_TEMPLATE =
  '<IMAGE_0> shows one fictional adult presenter. Show exactly the same person, with the same face, hair, clothes and light, ' +
  'turned to a three-quarter view from the left side, head and shoulders, vertical 9:16. Change only the angle. ' +
  'One person only. No text, no logos.';
const KEYFRAME_EDIT_TEMPLATE =
  '{refs} {verb} one fictional adult presenter. Show exactly the same person, with the same face, hair and clothes: {appearance}. ' +
  '{styleLine}. Vertical 9:16 photo, {framing}, looking into the camera, subject centered, the lower third of the frame free. ' +
  'One person only. No text, no logos, no products, no screens.';
const KEYFRAME_SOUL_TEMPLATE =
  'Photorealistic vertical 9:16 photo of the same fictional adult presenter: {appearance}. {styleLine}. ' +
  '{framing}, looking into the camera with a calm friendly expression, subject centered, the lower third of the frame free, soft even light. ' +
  'One person only. No text, no logos, no products, no screens.';
const SHEET_BRIEF_TEMPLATE =
  'Invented, fictional adult presenter for short product videos. Appearance: {appearance}. Style: {styleLine}. ' +
  'Natural, approachable, realistic look. Not based on any real person.';

/** The template set, versioned and hashed for the identity handle. */
export const PROMPT_TEMPLATE = {
  version: PROMPT_TEMPLATE_VERSION,
  sha256: sha256Hex(
    [PROMPT_TEMPLATE_VERSION, CLIP_TEMPLATE, SPEECH_LIP_SYNC, SPEECH_SILENT, WAN_TEMPLATE, WAN_NEGATIVE_PROMPT, KLING_TEMPLATE, PORTRAIT_TEMPLATE, SIDE_VIEW_TEMPLATE, KEYFRAME_EDIT_TEMPLATE, KEYFRAME_SOUL_TEMPLATE, SHEET_BRIEF_TEMPLATE, JSON.stringify([FRAMING_TEXT, CAMERA_TEXT, ACTION_TEXT])].join('\u0000'),
  ),
} as const;

/** Flatten user text for a prompt (see the file comment). */
export function promptSafe(value: string, maxLength: number): string {
  const flat = guardText(value)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/"/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > maxLength ? flat.slice(0, maxLength).trim() : flat;
}

/** Without a trailing full stop, so templates control punctuation. */
function sentence(value: string, maxLength: number): string {
  return promptSafe(value, maxLength).replace(/[.\s]+$/, '');
}

/** A sentence that opens with this text: first letter capitalised. */
function opening(value: string, maxLength: number): string {
  const text = sentence(value, maxLength);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? '');
}

/** `<IMAGE_1>`, `<IMAGE_1> and <IMAGE_2>`, `<IMAGE_1>, <IMAGE_2> and <IMAGE_3>`. */
export function imageTags(from: number, count: number): string {
  const tags = Array.from({ length: count }, (_, i) => `<IMAGE_${from + i}>`);
  if (tags.length <= 1) return tags.join('');
  return `${tags.slice(0, -1).join(', ')} and ${tags.at(-1)}`;
}

export interface ClipPromptInput {
  appearance: string;
  styleLine: string;
  clip: Pick<ClipSpec, 'line' | 'speech' | 'framing' | 'camera' | 'action'>;
  /** Reference images after the pinned first frame (`<IMAGE_0>`). */
  referenceCount: number;
}

/** xAI reference-to-video (and the simulator): the model speaks the line written here. */
export function buildClipPrompt(input: ClipPromptInput): string {
  const speech = input.clip.speech === 'lip_sync' ? fill(SPEECH_LIP_SYNC, { line: promptSafe(input.clip.line, 300) }) : SPEECH_SILENT;
  return fill(CLIP_TEMPLATE, {
    first: '<IMAGE_0> is the opening frame.',
    refs: imageTags(1, Math.max(1, input.referenceCount)),
    appearance: sentence(input.appearance, 600),
    styleLine: opening(input.styleLine, 300),
    framing: FRAMING_TEXT[input.clip.framing],
    camera: CAMERA_TEXT[input.clip.camera],
    action: ACTION_TEXT[input.clip.action],
    speech,
  });
}

/** Higgsfield Wan 2.6, driven by our approved WAV: describes motion only, never the words. */
export function buildWanClipPrompt(clip: Pick<ClipSpec, 'camera'>): string {
  return fill(WAN_TEMPLATE, { camera: CAMERA_TEXT[clip.camera] });
}

/** Higgsfield Kling 3.0 Pro silent shot: motion only. */
export function buildSilentMotionPrompt(clip: Pick<ClipSpec, 'camera' | 'action'>): string {
  return fill(KLING_TEMPLATE, { action: ACTION_TEXT[clip.action], camera: CAMERA_TEXT[clip.camera] });
}

/** Candidate front portraits (xAI image generation, Higgsfield Soul 2). */
export function buildPortraitPrompt(input: { appearance: string; styleLine: string }): string {
  return fill(PORTRAIT_TEMPLATE, { appearance: sentence(input.appearance, 600), styleLine: opening(input.styleLine, 300) });
}

/** A side view edited from the chosen front image (`<IMAGE_0>`). */
export function buildSideViewPrompt(): string {
  return SIDE_VIEW_TEMPLATE;
}

/** A keyframe per framing, edited from the front (and side) references (xAI image edits). */
export function buildKeyframeEditPrompt(input: { appearance: string; styleLine: string; framing: Framing; sourceCount: number }): string {
  const count = Math.max(1, input.sourceCount);
  return fill(KEYFRAME_EDIT_TEMPLATE, {
    refs: imageTags(0, count),
    verb: count > 1 ? 'show' : 'shows',
    appearance: sentence(input.appearance, 600),
    styleLine: opening(input.styleLine, 300),
    framing: FRAMING_TEXT[input.framing],
  });
}

/** A keyframe per framing from a trained Soul ID (Higgsfield Soul 2): no image tags. */
export function buildSoulKeyframePrompt(input: { appearance: string; styleLine: string; framing: Framing }): string {
  const framing = FRAMING_TEXT[input.framing];
  return fill(KEYFRAME_SOUL_TEMPLATE, {
    appearance: sentence(input.appearance, 600),
    styleLine: opening(input.styleLine, 300),
    framing: framing.charAt(0).toUpperCase() + framing.slice(1),
  });
}

/** The AI Influencer `brief` (at most 4,000 characters). */
export function buildSheetBrief(input: { appearance: string; styleLine: string }): string {
  return fill(SHEET_BRIEF_TEMPLATE, { appearance: sentence(input.appearance, 600), styleLine: opening(input.styleLine, 300) }).slice(0, 4_000);
}

/**
 * Text for xAI speech: the approved words exactly (normalised as the guard read them, so no
 * invisible character splits a word), with the TTS speech-tag syntax neutralised (`[laugh]`
 * would be performed, `<whisper>…</whisper>` would change the delivery).
 */
export function ttsSafeText(value: string): string {
  return guardText(value)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/<\/?[^<>]{0,40}>/g, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/\s+/g, ' ')
    .trim();
}
