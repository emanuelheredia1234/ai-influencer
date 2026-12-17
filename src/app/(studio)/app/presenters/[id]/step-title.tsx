'use client';

import { useEffect, useRef, type ReactNode } from 'react';

/**
 * The title of a wizard step, which can take keyboard and screen-reader focus (`tabIndex=-1`).
 * Focus moves here when the step appears because of the owner's last action (`focusOnMount`,
 * from the address after "Save and continue"), and when the step changes phase (`phase`) while
 * focus was lost, for example because the control that had it went away when the page
 * refreshed itself. It never takes focus away from a control that still has it.
 */
export function StepTitle({ children, phase, focusOnMount = false }: { children: ReactNode; phase: string; focusOnMount?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const seen = useRef<string | null>(null);
  useEffect(() => {
    const first = seen.current === null;
    const changed = !first && seen.current !== phase;
    seen.current = phase;
    const active = document.activeElement;
    const lost = !active || active === document.body;
    if ((first && focusOnMount) || (changed && lost)) ref.current?.focus();
  }, [phase, focusOnMount]);
  return (
    <span ref={ref} tabIndex={-1} className="rounded outline-offset-4 focus-visible:outline-2 focus-visible:outline-violet">
      {children}
    </span>
  );
}
