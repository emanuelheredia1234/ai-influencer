/**
 * Caption cues from timed scenes, as SubRip (.srt) and WebVTT (.vtt). The cue times are the
 * scene boundaries the video renderer uses, so burned-in captions and caption files agree.
 */

export interface CaptionScene {
  id?: string;
  durationMs: number;
  /** Spoken line or caption for this scene; empty scenes produce no cue. */
  caption?: string | null;
}

export interface CaptionCue {
  /** 1-based. */
  index: number;
  startMs: number;
  endMs: number;
  /** One or two lines separated by "\n". */
  text: string;
  sceneId?: string;
}

export interface CueOptions {
  /** Longest caption line. Default 32 characters. */
  maxCharsPerLine?: number;
  /** Lines shown at once. Default 2. */
  maxLines?: number;
  /** Pause before the next cue. Default 40 ms. */
  gapMs?: number;
  /** Shortest cue when one scene's text is split into several. Default 700 ms. */
  minCueMs?: number;
}

/** Break a sentence into lines of at most `maxChars`, never inside a word. */
export function splitCaptionLines(text: string, maxChars = 32): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    if (line && `${line} ${word}`.length > maxChars) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * One cue per scene line. Text longer than `maxLines` lines becomes several cues that share
 * the scene's time in proportion to their length.
 */
export function buildCues(scenes: readonly CaptionScene[], opts: CueOptions = {}): CaptionCue[] {
  const maxChars = opts.maxCharsPerLine ?? 32;
  const maxLines = opts.maxLines ?? 2;
  const gapMs = opts.gapMs ?? 40;
  const minCueMs = opts.minCueMs ?? 700;
  const cues: CaptionCue[] = [];
  let clock = 0;
  for (const scene of scenes) {
    const start = clock;
    const end = clock + Math.max(0, Math.round(scene.durationMs));
    clock = end;
    const caption = scene.caption?.replace(/\s+/g, ' ').trim();
    if (!caption || end <= start) continue;
    const lines = splitCaptionLines(caption, maxChars);
    const chunks: string[] = [];
    for (let i = 0; i < lines.length; i += maxLines) chunks.push(lines.slice(i, i + maxLines).join('\n'));
    const totalChars = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    let cueStart = start;
    chunks.forEach((text, i) => {
      if (cueStart >= end) return;
      const share = Math.max(minCueMs, Math.round((end - start) * (text.length / totalChars)));
      const cueEnd = i === chunks.length - 1 ? end : Math.min(end, cueStart + share);
      const shownUntil = Math.max(cueStart + 1, cueEnd - gapMs);
      cues.push({ index: cues.length + 1, startMs: cueStart, endMs: shownUntil, text, ...(scene.id ? { sceneId: scene.id } : {}) });
      cueStart = cueEnd;
    });
  }
  return cues;
}

function stamp(ms: number, separator: ',' | '.'): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const rest = total % 1000;
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(h)}:${two(m)}:${two(s)}${separator}${String(rest).padStart(3, '0')}`;
}

function cueLines(text: string): string[] {
  return text
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** SubRip: comma before the milliseconds, counters from 1, a blank line between cues. */
export function toSrt(cues: readonly CaptionCue[], opts: { eol?: '\n' | '\r\n' } = {}): string {
  const eol = opts.eol ?? '\n';
  if (cues.length === 0) return '';
  return (
    cues
      .map((cue, i) =>
        // "-->" inside the text would read as a timing line.
        [String(i + 1), `${stamp(cue.startMs, ',')} --> ${stamp(cue.endMs, ',')}`, ...cueLines(cue.text).map((l) => l.replace(/-->/g, '→'))].join(eol),
      )
      .join(eol + eol) + eol
  );
}

/** WebVTT: "WEBVTT" header, dot before the milliseconds; &, < and > are escaped. */
export function toVtt(cues: readonly CaptionCue[], opts: { settings?: string } = {}): string {
  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/--&gt;/g, '→');
  const settings = opts.settings ? ` ${opts.settings}` : '';
  const body = cues
    .map((cue, i) => [String(i + 1), `${stamp(cue.startMs, '.')} --> ${stamp(cue.endMs, '.')}${settings}`, ...cueLines(cue.text).map(escape)].join('\n'))
    .join('\n\n');
  return `WEBVTT\n\n${body}${body ? '\n' : ''}`;
}

/** The caption lines as one paragraph (for a script file or a platform's text field). */
export function toTranscript(cues: readonly CaptionCue[]): string {
  return cues
    .map((cue) => cue.text.replace(/\n/g, ' '))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}
