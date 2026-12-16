/**
 * The tracked redirect /go/<slug> (REQUIREMENTS A4): create a click with a click ID, flag
 * previews, prefetches, bots and tests, then redirect, even when recording the click fails.
 */
import { withWorkspace } from '@/db/client';
import { clicks } from '@/db/schema';
import { errorMessage } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { classifyRequest, referrerHostOf, type Classification } from './classify';
import { getLinkBySlug } from './links';
import { isFinishedSample } from './sessions';
import { withUtm } from './utm';

/** Query parameter that carries the opaque click id to the landing page. Nothing else is passed. */
export const CLICK_PARAM = 'c';

export interface RedirectRequest {
  slug: string;
  method: string;
  header: (name: string) => string | null | undefined;
  /** `?test=1` on the request. */
  testFlag?: boolean;
  /** The request carries the studio sign-in cookie (the owner checking a link). */
  fromStudioSession?: boolean;
  now: Date;
}

export type RedirectResult =
  | { kind: 'redirect'; location: string; clickId: string | null; classification: Classification['classification']; recorded: boolean }
  /** The link or its landing page is held: show a neutral "being updated" page. */
  | { kind: 'held'; clickId: string | null }
  | { kind: 'disabled' }
  | { kind: 'not_found' };

export interface ClickRecord {
  workspaceId: string;
  linkId: string;
  classification: Classification['classification'];
  device: Classification['device'];
  referrerHost: string | null;
  occurredAt: Date;
}

export type ClickWriter = (click: ClickRecord) => Promise<string>;

/** Default writer: one insert in the link's workspace. */
export const writeClick: ClickWriter = async (click) => {
  const id = newId('click');
  await withWorkspace(click.workspaceId, (tx) =>
    tx.insert(clicks).values({
      id,
      workspaceId: click.workspaceId,
      linkId: click.linkId,
      occurredAt: click.occurredAt,
      classification: click.classification,
      device: click.device,
      referrerHost: click.referrerHost,
    }),
  );
  return id;
};

export interface RedirectDeps {
  writer?: ClickWriter;
  /** Longest wait for the click write before redirecting anyway. Default 1.5 s. */
  writeTimeoutMs?: number;
  log?: (message: string) => void;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Decide where /go/<slug> sends the visitor and record the click. The click write is wrapped:
 * whatever happens to it (database down, timeout, constraint), the visitor is still redirected.
 */
export async function resolveRedirect(req: RedirectRequest, deps: RedirectDeps = {}): Promise<RedirectResult> {
  const log = deps.log ?? ((message: string) => console.error(message));
  const link = await getLinkBySlug(req.slug);
  if (!link) return { kind: 'not_found' };
  if (link.status === 'disabled') return { kind: 'disabled' };

  const request = classifyRequest({
    method: req.method,
    header: req.header,
    linkKind: link.kind,
    testFlag: req.testFlag,
    fromStudioSession: req.fromStudioSession,
  });
  // A finished sample is a fixed record: a visitor's click there counts as a test click.
  const sampleVisit = request.classification === 'human' && (await isFinishedSample(link.workspaceId, link.workspaceIsDemo).catch(() => false));
  const classified: Classification = sampleVisit ? { ...request, classification: 'test', reason: 'sample_workspace' } : request;

  let clickId: string | null = null;
  try {
    const work = (deps.writer ?? writeClick)({
      workspaceId: link.workspaceId,
      linkId: link.id,
      classification: classified.classification,
      device: classified.device,
      referrerHost: referrerHostOf(req.header('referer')),
      occurredAt: req.now,
    });
    clickId = await withTimeout(work, deps.writeTimeoutMs ?? 1_500);
  } catch (error) {
    // Never block the visitor on analytics. The slug and reason are logged, nothing personal.
    log(`[traffic] click for /go/${link.slug} was not recorded: ${errorMessage(error)}`);
    clickId = null;
  }

  const held =
    link.status === 'on_hold' ||
    // A page that is held, not yet published or put away cannot take visitors either.
    (link.destinationKind === 'landing_page' && link.landingPageStatus !== 'published');
  if (held) return { kind: 'held', clickId };

  let location: string;
  if (link.destinationKind === 'landing_page') {
    const params = new URLSearchParams();
    // Only the opaque click id, and only for clicks that can be credited later.
    if (clickId && (classified.classification === 'human' || classified.classification === 'test')) params.set(CLICK_PARAM, clickId);
    const query = params.toString();
    location = `/p/${encodeURIComponent(link.landingPageSlug!)}${query ? `?${query}` : ''}`;
  } else {
    location = withUtm(link.destinationUrl!, link.utm);
  }
  return { kind: 'redirect', location, clickId, classification: classified.classification, recorded: clickId !== null };
}
