/**
 * Typed failures of the media library. Both classes are AppErrors, so a server action or a
 * job handler can show `message` to the owner as it is and branch on `code`.
 */
import { AppError } from '@/lib/errors';

export type MediaErrorCode =
  /** The document needs a password before it can be read. */
  | 'encrypted'
  /** The bytes are not a readable document of the expected type. */
  | 'unreadable'
  /** Over a byte, pixel or memory limit. */
  | 'too_large'
  | 'too_many_pages'
  /** Processing was stopped at the time limit. */
  | 'timeout'
  /** The caller cancelled the work through its AbortSignal. */
  | 'aborted'
  /** FFmpeg is missing or lacks an encoder the render needs. */
  | 'ffmpeg_unavailable'
  /** FFmpeg or the frame renderer stopped with an error. */
  | 'render_failed';

export class MediaError extends AppError {
  declare readonly code: MediaErrorCode;

  constructor(code: MediaErrorCode, message: string, detail?: Record<string, unknown>) {
    super(code, message, code === 'ffmpeg_unavailable' ? 503 : 422, detail);
  }
}

export type FetchErrorCode =
  | 'bad_url'
  | 'bad_scheme'
  | 'bad_port'
  | 'credentials'
  /** The host name is on the internal-names list (localhost, *.internal, …). */
  | 'blocked_host'
  /** The address is not publicly routable (loopback, private, link-local, metadata, …). */
  | 'blocked_address'
  /** The workspace allows page imports from an approved list of hosts and this host is not on it. */
  | 'host_not_allowed'
  | 'dns_failed'
  | 'too_many_redirects'
  | 'bad_redirect'
  | 'too_large'
  | 'timeout'
  | 'bad_content_type'
  | 'http_error'
  | 'network';

/** A page import that was refused or failed. Nothing was stored. */
export class FetchBlockedError extends AppError {
  declare readonly code: FetchErrorCode;

  constructor(code: FetchErrorCode, message: string, detail?: Record<string, unknown>) {
    super(code, message, 422, detail);
  }
}

export function isMediaError(error: unknown): error is MediaError {
  return error instanceof MediaError;
}
