import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { dmMono, dmSans, spaceGrotesk } from './fonts';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'AI Influencer Studio', template: '%s · AI Influencer Studio' },
  description:
    'Turn a product file or a website into a campaign. Follow the clicks through checkout and see what each sale earned.',
  applicationName: 'AI Influencer Studio',
  // Order numbers and prices are not phone numbers.
  formatDetection: { telephone: false, email: false, address: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#1b1740',
  colorScheme: 'light',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${dmSans.variable} ${spaceGrotesk.variable} ${dmMono.variable}`}>
      <body className="min-h-dvh">{children}</body>
    </html>
  );
}
