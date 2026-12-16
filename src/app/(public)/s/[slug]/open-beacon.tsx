'use client';

import { useEffect } from 'react';

/**
 * Tells the server that a person opened the sample, at most once per browser per day. The
 * marker lives in this browser's local storage and is never sent anywhere: no cookie, no
 * identifier. Reloads, back/forward visits and link-preview fetches (which run no script) are
 * therefore not counted.
 */
export function OpenBeacon({ slug }: { slug: string }) {
  useEffect(() => {
    const key = `sample-open:${slug}`;
    const today = new Date().toISOString().slice(0, 10);
    try {
      if (window.localStorage.getItem(key) === today) return;
      window.localStorage.setItem(key, today);
    } catch {
      // Storage blocked: count the open anyway; at worst a reload counts twice.
    }
    void fetch(`/s/${slug}/open`, { method: 'POST', credentials: 'same-origin', keepalive: true, cache: 'no-store' }).catch(() => undefined);
  }, [slug]);
  return null;
}
