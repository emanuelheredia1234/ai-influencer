/**
 * Input checks shared by the adapters: the bytes are what the identity handle says they are
 * (sha256), they are the type they claim to be, and a clip uses exactly the approved keyframe
 * and references, in order. A mismatch is a bug or tampering, never something to send.
 */
import { sha256Hex } from '@/lib/crypto';
import { BlockedError, ValidationError } from '@/lib/errors';
import { sniffFile } from '@/server/media/sniff';
import { PROMPT_TEMPLATE } from './prompt';
import type { ClipInputs, ClipSpec, IdentityHandle, MediaInput } from './types';
import { isWav, parseWav } from './wav';

/** Largest single input sent to a provider. */
export const MAX_INPUT_BYTES = 20 * 1_048_576;

export function verifyMediaInput(input: MediaInput): void {
  if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_INPUT_BYTES) {
    throw new ValidationError(`Input ${input.assetId} is empty or larger than ${MAX_INPUT_BYTES / 1_048_576} MB.`);
  }
  if (sha256Hex(input.bytes) !== input.sha256) throw new ValidationError(`Input ${input.assetId} does not match its recorded checksum.`);
  const mime = input.mime === 'audio/x-wav' ? 'audio/wav' : input.mime;
  if (mime === 'audio/wav') {
    if (!isWav(input.bytes)) throw new ValidationError(`Input ${input.assetId} is not a WAV file.`);
    try {
      parseWav(input.bytes);
    } catch (error) {
      throw new ValidationError(`Input ${input.assetId} is not a readable WAV file (${error instanceof Error ? error.message : 'unknown format'}).`);
    }
    return;
  }
  const sniffed = sniffFile(input.bytes).mime;
  if (sniffed !== mime) throw new ValidationError(`Input ${input.assetId} says ${input.mime} but is ${sniffed}.`);
}

/** The clip's inputs are the identity's approved keyframe and references, byte for byte. */
export function verifyClipInputs(identity: IdentityHandle, clip: ClipSpec, inputs: ClipInputs): void {
  // The approval binds to the prompt template too: a clip is never made with a different one.
  if (identity.promptTemplate.sha256 !== PROMPT_TEMPLATE.sha256) {
    throw new BlockedError(
      'presenter_template_changed',
      `This presenter look was approved with prompt template ${identity.promptTemplate.version}, and the app now uses ${PROMPT_TEMPLATE.version}. Make a new revision of the look and approve it before more clips are made.`,
      { approved: identity.promptTemplate, current: { version: PROMPT_TEMPLATE.version, sha256: PROMPT_TEMPLATE.sha256 } },
    );
  }
  const keyframe = identity.keyframes[clip.framing];
  if (!keyframe) throw new ValidationError(`This presenter look has no approved ${clip.framing.replace('_', ' ')} keyframe.`);
  if (inputs.keyframe.sha256 !== keyframe.sha256) throw new ValidationError('The keyframe is not the approved one for this framing.');
  if (inputs.references.length !== identity.references.length || inputs.references.some((r, i) => r.sha256 !== identity.references[i]!.sha256)) {
    throw new ValidationError('The reference images are not the approved ones, in the approved order.');
  }
  verifyMediaInput(inputs.keyframe);
  inputs.references.forEach(verifyMediaInput);
  if (inputs.keyframe.mime.startsWith('audio/') || inputs.references.some((r) => r.mime.startsWith('audio/'))) {
    throw new ValidationError('Keyframes and references are images.');
  }
  if (clip.voiceLine) {
    verifyMediaInput(clip.voiceLine);
    if (!clip.voiceLine.mime.startsWith('audio/')) throw new ValidationError('The voice line is a WAV file.');
  }
}

export function dataUri(input: MediaInput): string {
  return `data:${input.mime === 'audio/x-wav' ? 'audio/wav' : input.mime};base64,${Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength).toString('base64')}`;
}

/** The stored stand-in for inline media. */
export function mediaMarker(input: MediaInput): { assetId: string; sha256: string } {
  return { assetId: input.assetId, sha256: input.sha256 };
}

/** True when a body still holds stored stand-ins instead of media (a stored record, not a wire body). */
export function hasMediaMarker(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((v) => hasMediaMarker(v, depth + 1));
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 2 && typeof rec.assetId === 'string' && typeof rec.sha256 === 'string') return true;
  return keys.some((k) => hasMediaMarker(rec[k], depth + 1));
}
