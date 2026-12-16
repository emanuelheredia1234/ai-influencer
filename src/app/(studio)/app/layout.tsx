import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { getPageCtx } from './_lib/ctx';
import { ConsoleShell } from './_shell/shell';
import { getShellData } from './_shell/shell-data';

export const metadata: Metadata = {
  // The console is private: keep every page under /app out of search engines.
  robots: { index: false, follow: false },
};

export default async function ConsoleLayout({ children }: { children: ReactNode }) {
  // Redirects to /login without a valid session.
  const ctx = await getPageCtx();
  const shell = await getShellData();
  return (
    <ConsoleShell ctx={ctx} shell={shell}>
      {children}
    </ConsoleShell>
  );
}
