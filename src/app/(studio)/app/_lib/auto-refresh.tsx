'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/**
 * Re-reads the server-rendered page every few seconds while background work it shows is still
 * running (presenter steps, clips, a render). Typed text in forms on the page is kept: a
 * refresh re-renders the server parts only.
 */
export function AutoRefresh({ active, everyMs = 3000, label = 'Updating as each step finishes…' }: { active: boolean; everyMs?: number; label?: string }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => router.refresh(), everyMs);
    return () => clearInterval(timer);
  }, [active, everyMs, router]);
  return active ? (
    <p role="status" className="text-sm text-slate">
      {label}
    </p>
  ) : null;
}
