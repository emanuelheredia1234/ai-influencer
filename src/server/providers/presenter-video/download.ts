/**
 * Downloads of provider outputs into the app (presenter-video design §6.4.1).
 *
 * - https only, no credentials in the URL, default port only;
 * - the host must be one the adapter expects (exact name, or `*.example.com` for subdomains),
 *   on every redirect hop (followed by hand, at most 3);
 * - never sends the API key or any cookie;
 * - one deadline for the whole transfer, the caller's AbortSignal honoured: a cancelled download
 *   (a pause, a stopping worker) is an interruption, retryable, never a refusal of the result;
 * - a byte cap enforced while streaming (a lying Content-Length does not help);
 * - the bytes are sniffed, and the kind must be one the operation produces.
 *
 * Provider hosts are allowlisted by name, so the DNS-level address pinning of the page importer
 * (`media/fetch.ts`) is not needed here: an output URL pointing anywhere else is refused.
 */
import { sha256Hex } from '@/lib/crypto';
import { sniffFile } from '@/server/media/sniff';
import { deadline, isAbortLike } from './http';
import { PresenterVideoError, testHooksAllowed, type DownloadedMedia, type DownloadKind, type GenerationOpType, type PollOutput } from './types';
import { isWav } from './wav';

export interface DownloadTestHooks {
  /** Exact `host:port` values allowed over plain http (the local fake server). Test runs only. */
  allowHttpHostPorts?: readonly string[];
}

export interface DownloadOptions {
  allowHosts: readonly string[];
  maxBytes: number;
  timeoutMs: number;
  expect: readonly DownloadKind[];
  signal?: AbortSignal;
  fetch?: typeof fetch;
  testOnly?: DownloadTestHooks;
}

const MIME: Record<DownloadKind, string> = { mp4: 'video/mp4', png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', wav: 'audio/wav' };

/** What each operation is allowed to return. */
export function expectedKinds(op: GenerationOpType): readonly DownloadKind[] {
  return op === 'clip' ? ['mp4'] : ['png', 'jpeg', 'webp'];
}

export function hostAllowed(host: string, allowHosts: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return allowHosts.some((entry) => {
    const rule = entry.trim().toLowerCase().replace(/\.$/, '');
    if (!rule) return false;
    if (rule.startsWith('*.')) return h.endsWith(rule.slice(1)) && h.length > rule.length - 1;
    return h === rule;
  });
}

function checkUrl(raw: string, opts: DownloadOptions, base?: URL): URL {
  let url: URL;
  try {
    url = base ? new URL(raw, base) : new URL(raw);
  } catch {
    throw new PresenterVideoError('download_refused', 'The provider returned an output address that is not valid.');
  }
  const hostPort = `${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
  const testHttp = url.protocol === 'http:' && Boolean(opts.testOnly?.allowHttpHostPorts?.includes(hostPort));
  if (opts.testOnly && !testHooksAllowed()) throw new Error('Download test hooks can only be used in a test run.');
  if (url.protocol !== 'https:' && !testHttp) throw new PresenterVideoError('download_refused', 'Provider outputs are downloaded over https only.');
  if (url.username || url.password) throw new PresenterVideoError('download_refused', 'The output address carries credentials, so it was not opened.');
  if (!testHttp && url.port && url.port !== '443') throw new PresenterVideoError('download_refused', 'The output address uses a non-standard port, so it was not opened.');
  if (!testHttp && !hostAllowed(url.hostname, opts.allowHosts)) {
    throw new PresenterVideoError('download_refused', `The output is on ${url.hostname}, which is not one of the provider's known hosts, so it was not downloaded.`, {
      detail: { host: url.hostname, reason: 'host_not_allowed' },
    });
  }
  return url;
}

/** Identify the downloaded bytes; refuse anything the operation does not produce. */
export function sniffOutput(bytes: Uint8Array, expect: readonly DownloadKind[]): { kind: DownloadKind; mime: string } {
  let kind: DownloadKind | null = null;
  if (isWav(bytes)) kind = 'wav';
  else {
    const sniffed = sniffFile(bytes).kind;
    if (sniffed === 'mp4' || sniffed === 'png' || sniffed === 'jpeg' || sniffed === 'webp') kind = sniffed;
  }
  if (!kind || !expect.includes(kind)) {
    throw new PresenterVideoError('download_failed', `The provider returned ${kind ? `a ${kind.toUpperCase()} file` : 'a file of an unknown type'} where ${expect.map((k) => k.toUpperCase()).join(' or ')} was expected.`);
  }
  return { kind, mime: MIME[kind] };
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new PresenterVideoError('download_refused', `The output is larger than the ${Math.round(maxBytes / 1_048_576)} MB limit, so it was not kept.`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** The caller stopped the transfer (a pause, a stopping worker): try again later, the result is still there. */
function interrupted(): PresenterVideoError {
  return new PresenterVideoError('download_failed', 'The download was interrupted before it finished; it is tried again later.', { retryable: true, detail: { interrupted: true } });
}

/** True when the download was refused because the output is on a host the adapter does not expect. */
export function isHostRefusal(error: unknown): error is PresenterVideoError {
  return error instanceof PresenterVideoError && error.code === 'download_refused' && error.detail?.reason === 'host_not_allowed';
}

/**
 * Extra output hosts from the environment (comma separated; exact names, or `*.example.com` for
 * its subdomains), added to an adapter's built-in list. Higgsfield's API output host is not
 * documented: when a result is refused for its host, the owner adds the host here and the result
 * is collected on the next check. Invalid entries are ignored.
 */
export function extraDownloadHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(',')
        .map((h) => h.trim().toLowerCase().replace(/\.$/, ''))
        .filter((h) => /^(\*\.)?(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h)),
    ),
  ].slice(0, 20);
}

/** Download one output URL under the rules above. */
export async function downloadOutput(rawUrl: string, opts: DownloadOptions): Promise<DownloadedMedia> {
  const doFetch = opts.fetch ?? fetch;
  const signal = deadline(opts.timeoutMs, opts.signal);
  let url = checkUrl(rawUrl, opts);
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await doFetch(url, { method: 'GET', redirect: 'manual', signal, headers: { accept: '*/*' }, credentials: 'omit' });
    } catch (error) {
      if (opts.signal?.aborted) throw interrupted();
      throw new PresenterVideoError('download_failed', isAbortLike(error) ? 'The output download did not finish in time.' : 'The output could not be downloaded.', { retryable: true });
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel().catch(() => undefined);
      const location = res.headers.get('location');
      if (!location || hop >= 3) throw new PresenterVideoError('download_failed', 'The output address redirected too often or without a target.');
      url = checkUrl(location, opts, url);
      continue;
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      throw new PresenterVideoError('download_failed', `The output address answered with HTTP ${res.status}.`, { httpStatus: res.status, retryable: res.status >= 500 || res.status === 429 });
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > opts.maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new PresenterVideoError('download_refused', `The output is larger than the ${Math.round(opts.maxBytes / 1_048_576)} MB limit, so it was not kept.`);
    }
    let bytes: Uint8Array;
    try {
      bytes = await readCapped(res, opts.maxBytes);
    } catch (error) {
      if (error instanceof PresenterVideoError) throw error;
      if (opts.signal?.aborted) throw interrupted();
      throw new PresenterVideoError('download_failed', isAbortLike(error) ? 'The output download did not finish in time.' : 'The output download broke off.', { retryable: true });
    }
    const { kind, mime } = sniffOutput(bytes, opts.expect);
    return { bytes, kind, mime, sha256: sha256Hex(bytes), source: url.href };
  }
}

/** An inline output (the simulator's): only sniffed and hashed. */
export function inlineOutput(output: PollOutput, expect: readonly DownloadKind[], maxBytes: number): DownloadedMedia {
  const bytes = output.inline;
  if (!bytes) throw new PresenterVideoError('download_failed', 'The output has no data.');
  if (bytes.byteLength > maxBytes) throw new PresenterVideoError('download_refused', 'The output is larger than the size limit.');
  const { kind, mime } = sniffOutput(bytes, expect);
  return { bytes, kind, mime, sha256: sha256Hex(bytes), source: 'inline' };
}
