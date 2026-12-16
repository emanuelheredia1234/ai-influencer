'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/** Reloads the server-rendered progress every few seconds while the preview runs. */
export function AutoRefresh({ active, everyMs = 2500 }: { active: boolean; everyMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => router.refresh(), everyMs);
    return () => clearInterval(timer);
  }, [active, everyMs, router]);
  return active ? (
    <p role="status" className="text-sm text-slate">
      Updating as each step finishes…
    </p>
  ) : null;
}
