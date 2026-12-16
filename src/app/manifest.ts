import type { MetadataRoute } from 'next';

/** Lets the owner add the console to a phone's home screen and open it like an app. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'AI Influencer Studio',
    short_name: 'Studio',
    description: 'Turn a product file or a website into a campaign. Follow the clicks through checkout and see what each sale earned.',
    start_url: '/app',
    display: 'standalone',
    background_color: '#f4f5f8',
    theme_color: '#1b1740',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
