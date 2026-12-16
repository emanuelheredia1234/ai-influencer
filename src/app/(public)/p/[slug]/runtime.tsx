'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';

type Consent = 'granted' | 'declined' | 'unset';
type EventType = 'page_view' | 'exposure' | 'scroll_25' | 'scroll_50' | 'scroll_75' | 'scroll_100' | 'sample_click' | 'cta_click' | 'page_error';

interface RuntimeValue {
  sessionRef: string | null;
  consent: Consent;
  track: (type: EventType, meta?: Record<string, string>) => void;
  /** The session reference once the handshake answers, or null after `ms` (checkout never waits longer). */
  waitForSession: (ms: number) => Promise<string | null>;
}

const RuntimeContext = createContext<RuntimeValue>({ sessionRef: null, consent: 'unset', track: () => undefined, waitForSession: async () => null });

function eventId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface LandingRuntimeProps {
  slug: string;
  versionId: string;
  clickRef: string | null;
  consentMode: 'opt_in' | 'opt_out';
  initialConsent: Consent;
  /** Set when this visitor is in a running page test: exposure is sent once the page has rendered. */
  inExperiment: boolean;
  children: ReactNode;
}

/**
 * First-party page runtime: opens the visitor session (necessary for checkout), and while
 * measurement is permitted sends anonymous page events to /api/t. No third-party script,
 * pixel or replay; nothing is sent to anyone else.
 */
export function LandingRuntime({ slug, versionId, clickRef, consentMode, initialConsent, inExperiment, children }: LandingRuntimeProps) {
  const [consent, setConsent] = useState<Consent>(initialConsent);
  const [sessionRef, setSessionRef] = useState<string | null>(null);
  const [permitted, setPermitted] = useState(false);
  const queue = useRef<{ type: EventType; clientEventId: string; meta?: Record<string, string> }[]>([]);
  const sent = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handshake = useRef<Promise<string | null> | null>(null);

  const flush = useCallback(() => {
    if (!sessionRef || queue.current.length === 0) return;
    // Up to ten events per request; anything left goes out in the next request.
    while (queue.current.length > 0) {
      const batch = queue.current.splice(0, 10);
      const body = JSON.stringify({ kind: 'events', sessionRef, events: batch });
      void fetch('/api/t', { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'application/json' } }).catch(() => undefined);
    }
  }, [sessionRef]);

  const track = useCallback(
    (type: EventType, meta?: Record<string, string>) => {
      if (!permitted || !sessionRef) return;
      // Milestones and one-off events are sent once per page view.
      const once = type !== 'sample_click' && type !== 'cta_click' && type !== 'page_error';
      if (once) {
        if (sent.current.has(type)) return;
        sent.current.add(type);
      }
      queue.current.push({ type, clientEventId: eventId(), ...(meta ? { meta } : {}) });
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(flush, 400);
    },
    [permitted, sessionRef, flush],
  );

  // Session handshake, again whenever the visitor changes their consent answer.
  useEffect(() => {
    let cancelled = false;
    const body = JSON.stringify({ kind: 'session', slug, versionId, clickRef, consent });
    handshake.current = fetch('/api/t', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { sessionRef?: string; permitted?: boolean } | null) => {
        if (!data?.sessionRef) return null;
        if (!cancelled) {
          setSessionRef(data.sessionRef);
          setPermitted(Boolean(data.permitted));
        }
        return data.sessionRef;
      })
      .catch(() => null);
    // The click id has done its job: keep it out of copied or shared addresses.
    if (clickRef && window.location.search.includes('c=')) {
      const url = new URL(window.location.href);
      url.searchParams.delete('c');
      window.history.replaceState(null, '', url.pathname + (url.search ? url.search : '') + url.hash);
    }
    return () => {
      cancelled = true;
    };
  }, [slug, versionId, clickRef, consent]);

  // Page view and exposure (the variant has rendered by the time this runs).
  useEffect(() => {
    if (!permitted || !sessionRef) return;
    track('page_view');
    if (inExperiment) track('exposure');
  }, [permitted, sessionRef, inExperiment, track]);

  // Scroll milestones, tracked clicks and page errors.
  useEffect(() => {
    if (!permitted || !sessionRef) return;
    const onScroll = () => {
      const doc = document.documentElement;
      const max = doc.scrollHeight - window.innerHeight;
      const depth = max <= 0 ? 1 : window.scrollY / max;
      for (const mark of [25, 50, 75, 100] as const) {
        if (depth * 100 >= mark - 1) track(`scroll_${mark}`);
      }
    };
    const onClick = (event: MouseEvent) => {
      const el = (event.target as Element | null)?.closest('[data-track]');
      if (!el) return;
      const type = el.getAttribute('data-track');
      if (type === 'sample_click' || type === 'cta_click') track(type, el.getAttribute('data-track-label') ? { label: el.getAttribute('data-track-label')! } : undefined);
    };
    const onError = () => track('page_error', { code: 'script_error' });
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('click', onClick);
    window.addEventListener('error', onError);
    const onHide = () => flush();
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('scroll', onScroll);
      document.removeEventListener('click', onClick);
      window.removeEventListener('error', onError);
      window.removeEventListener('pagehide', onHide);
    };
  }, [permitted, sessionRef, track, flush]);

  const waitForSession = useCallback(
    (ms: number) =>
      Promise.race([handshake.current ?? Promise.resolve(null), new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]),
    [],
  );
  const value = useMemo(() => ({ sessionRef, consent, track, waitForSession }), [sessionRef, consent, track, waitForSession]);
  return (
    <RuntimeContext.Provider value={value}>
      {children}
      <ConsentNotice mode={consentMode} consent={consent} onChange={setConsent} />
    </RuntimeContext.Provider>
  );
}

function ConsentNotice({ mode, consent, onChange }: { mode: 'opt_in' | 'opt_out'; consent: Consent; onChange: (c: Consent) => void }) {
  const [open, setOpen] = useState(consent === 'unset');
  if (!open) {
    return (
      <div className="mx-auto max-w-2xl px-4 pb-6 text-center text-xs text-slate">
        <button type="button" className="min-h-11 underline" onClick={() => setOpen(true)}>
          Privacy choices
        </button>
      </div>
    );
  }
  const choose = (c: Consent) => {
    onChange(c);
    setOpen(false);
  };
  return (
    <div role="region" aria-label="Privacy choices" className="sticky bottom-0 z-10 border-t border-line bg-white/95 px-4 py-3 shadow-[0_-4px_16px_rgba(27,23,64,0.08)] backdrop-blur">
      <div className="mx-auto flex max-w-2xl flex-col gap-3 sm:flex-row sm:items-center">
        <p className="min-w-0 flex-1 text-sm leading-5 text-ink">
          {mode === 'opt_out'
            ? 'This page counts visits anonymously so the seller can see which videos help. No ads, pixels or recordings. Checkout works either way.'
            : 'May this page count your visit anonymously? It helps the seller see which videos help. No ads, pixels or recordings. Checkout works either way.'}
        </p>
        <div className="flex flex-none gap-2">
          <button
            type="button"
            onClick={() => choose('declined')}
            className="min-h-11 rounded-lg border border-slate/40 bg-white px-3 text-sm font-medium text-ink hover:bg-wash"
          >
            Necessary only
          </button>
          <button type="button" onClick={() => choose('granted')} className="min-h-11 rounded-lg bg-violet px-3 text-sm font-medium text-white hover:bg-violet-deep">
            {mode === 'opt_out' ? 'OK' : 'Allow'}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * The buy button. Posts only the served version and the opaque session reference; the server
 * resolves product, price and currency.
 */
export function CheckoutButton({ versionId, label }: { versionId: string; label: string }) {
  const { sessionRef, waitForSession } = useContext(RuntimeContext);
  // A tap that comes before the session handshake answered waits for it briefly, so the order
  // keeps the link it came from; checkout itself never depends on it.
  const waiting = useRef(false);
  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    if (sessionRef) return;
    event.preventDefault();
    if (waiting.current) return;
    waiting.current = true;
    const form = event.currentTarget;
    const ref = await waitForSession(2_500);
    const field = form.elements.namedItem('sessionRef');
    if (field instanceof HTMLInputElement) field.value = ref ?? '';
    waiting.current = false;
    form.submit();
  };
  return (
    <form method="post" action="/api/checkout" onSubmit={onSubmit}>
      <input type="hidden" name="landingPageVersionId" value={versionId} />
      <input type="hidden" name="sessionRef" value={sessionRef ?? ''} />
      <button
        type="submit"
        data-track="cta_click"
        className="inline-flex min-h-12 w-full items-center justify-center rounded-xl bg-violet px-6 text-base font-semibold text-white hover:bg-violet-deep sm:w-auto"
      >
        {label}
      </button>
    </form>
  );
}
