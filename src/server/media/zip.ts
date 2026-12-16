/**
 * Zip bundles for exports (video, thumbnail, captions, script, checklist).
 *
 * `zipStream` is pull-driven: one source chunk is read per pull, so a slow download slows the
 * reading and memory stays flat however large an entry is. Already-compressed files (MP4, JPEG,
 * PNG, …) are stored; everything else is deflated.
 *
 * Entry names often contain product or campaign names typed by a person. They are sanitised
 * rather than trusted: no absolute paths, no "..", no backslashes, no duplicates.
 */
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { charClass } from './chars';

export interface ZipEntry {
  /** Path inside the archive, with "/" between folders. Sanitised before use. */
  name: string;
  /** In-memory content. A string is stored as UTF-8. */
  bytes?: Uint8Array | string;
  /** Streamed content, for large files. Give either `bytes` or `stream`. */
  stream?: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
  /** true = store without compression. Default: decided from the file extension. */
  store?: boolean;
  mtime?: Date;
}

export interface ZipOptions {
  /** Timestamp for entries without their own. Pass `ctx.now()` from domain code. Default: now. */
  mtime?: Date;
}

/** Every control code, including tab and line breaks. Used with String.replace only. */
const ALL_CONTROLS = charClass([[0x00, 0x1f], 0x7f]);
const STORED_EXTENSIONS = new Set(['mp4', 'm4v', 'mov', 'webm', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'zip', 'docx', 'xlsx', 'pptx', 'mp3', 'm4a', 'aac', 'woff2']);
const CHUNK = 64 * 1024;
const MAX_SEGMENT = 120;
const MAX_PATH = 240;

/**
 * Make a safe archive path from any string: forward slashes only, no leading slash or drive
 * letter, no "." or ".." parts, no control characters, no characters Windows refuses.
 * Returns "file" when nothing usable is left.
 */
export function sanitizeZipName(name: string): string {
  const parts = String(name)
    .normalize('NFC')
    .replace(/\\/g, '/')
    .replace(ALL_CONTROLS, '')
    .replace(/^[A-Za-z]:/, '')
    .split('/')
    .map((part) =>
      part
        .replace(/[<>:"|?*]/g, '_')
        .trim()
        // Windows drops trailing dots and spaces; remove them so names survive a round trip.
        .replace(/[. ]+$/, ''),
    )
    .filter((part) => part !== '' && part !== '.' && part !== '..')
    .map((part) => {
      if (part.length <= MAX_SEGMENT) return part;
      const dot = part.lastIndexOf('.');
      const ext = dot > 0 && part.length - dot <= 10 ? part.slice(dot) : '';
      return part.slice(0, MAX_SEGMENT - ext.length) + ext;
    });
  let path = parts.join('/');
  if (path.length > MAX_PATH) path = parts.slice(-1)[0] ?? '';
  return path || 'file';
}

/** `report.txt` → `report (2).txt` until the name is free. Comparison ignores letter case. */
function uniqueName(name: string, taken: Set<string>): string {
  let candidate = name;
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  const hasExt = dot > slash + 1;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : '';
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${ext}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}

/**
 * The names the entries will get in the archive, in order. Unique ignoring letter case, and no
 * file gets a path that another entry uses as a folder ("notes" next to "notes/today.txt"
 * becomes "notes (2)"), since unzip tools cannot create both.
 */
export function zipEntryNames(entries: readonly Pick<ZipEntry, 'name'>[]): string[] {
  const sanitized = entries.map((entry) => sanitizeZipName(entry.name));
  // Folders are reserved up front. Renaming only ever changes the last part of a path, so
  // the folders of every entry stay as they are.
  const taken = new Set<string>();
  for (const name of sanitized) {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) taken.add(parts.slice(0, i).join('/').toLowerCase());
  }
  return sanitized.map((name) => uniqueName(name, taken));
}

function clampDate(date: Date): Date {
  // The zip format stores years 1980 to 2099.
  const time = date.getTime();
  if (!Number.isFinite(time)) return new Date(Date.UTC(1980, 0, 1));
  return new Date(Math.min(Date.UTC(2099, 11, 31), Math.max(Date.UTC(1980, 0, 2), time)));
}

async function* chunksOf(entry: ZipEntry): AsyncGenerator<Uint8Array> {
  if (entry.stream) {
    if (Symbol.asyncIterator in entry.stream) {
      yield* entry.stream as AsyncIterable<Uint8Array>;
    } else {
      const reader = (entry.stream as ReadableStream<Uint8Array>).getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) yield value;
        }
      } finally {
        reader.releaseLock();
      }
    }
    return;
  }
  const data = typeof entry.bytes === 'string' ? new TextEncoder().encode(entry.bytes) : (entry.bytes ?? new Uint8Array(0));
  for (let offset = 0; offset < data.length; offset += CHUNK) yield data.subarray(offset, offset + CHUNK);
}

/** A zip archive as a web ReadableStream, ready for `new Response(stream, …)`. */
export function zipStream(entries: readonly ZipEntry[], opts: ZipOptions = {}): ReadableStream<Uint8Array> {
  for (const entry of entries) {
    if (entry.bytes !== undefined && entry.stream !== undefined) throw new TypeError(`Zip entry "${entry.name}" has both bytes and a stream; give one.`);
  }
  const names = zipEntryNames(entries);
  const defaultTime = clampDate(opts.mtime ?? new Date());

  let queue: Uint8Array[] = [];
  let failure: Error | null = null;
  let finished = false;
  const zip = new Zip((error, chunk, final) => {
    if (error) {
      failure = error;
      return;
    }
    if (chunk.length) queue.push(chunk);
    if (final) finished = true;
  });

  async function* steps(): AsyncGenerator<void> {
    for (const [i, entry] of entries.entries()) {
      const name = names[i]!;
      const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
      const store = entry.store ?? STORED_EXTENSIONS.has(ext);
      const file = store ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 6 });
      file.mtime = clampDate(entry.mtime ?? defaultTime);
      zip.add(file);
      // Hold one chunk back so the last one can be marked final.
      let held: Uint8Array | null = null;
      for await (const chunk of chunksOf(entry)) {
        if (held) {
          file.push(held, false);
          yield;
        }
        held = chunk;
      }
      file.push(held ?? new Uint8Array(0), true);
      yield;
    }
    zip.end();
    yield;
  }

  const iterator = steps();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          while (queue.length === 0 && !finished) {
            const { done } = await iterator.next();
            if (failure) throw failure;
            if (done) break;
          }
          if (failure) throw failure;
          for (const chunk of queue) controller.enqueue(chunk);
          queue = [];
          if (finished) controller.close();
        } catch (error) {
          zip.terminate();
          controller.error(error);
        }
      },
      async cancel() {
        // The reader went away: stop reading sources.
        await iterator.return?.(undefined);
        zip.terminate();
      },
    },
    { highWaterMark: 1 },
  );
}

/** A whole archive in memory. For small bundles; stream anything that holds a video. */
export async function zipBuffer(entries: readonly ZipEntry[], opts: ZipOptions = {}): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = zipStream(entries, opts).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Response headers for a zip download with a file name that may contain any characters. */
export function zipDownloadHeaders(filename: string): Record<string, string> {
  const safe = sanitizeZipName(filename).replace(/\//g, '-');
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  };
}
