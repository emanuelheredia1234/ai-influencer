import type { NextConfig } from 'next';

const list = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

// The Replit workspace preview is served from https://<id>.<cluster>.replit.dev. That host has
// two labels in front of replit.dev, so the pattern must be `**.replit.dev` (`*.` matches one).
const replitDevDomain = process.env.REPLIT_DEV_DOMAIN;

// Pages may be framed only by the app itself. The Replit workspace preview (not a published
// deployment) shows the app in a frame on replit.com, so that origin is allowed there only.
const replitPreview = process.env.REPLIT_DEPLOYMENT !== '1' && Boolean(replitDevDomain?.trim());
const frameAncestors = ["'self'", ...(replitPreview ? ['https://replit.com', 'https://*.replit.com', 'https://*.replit.dev'] : [])];
const securityHeaders = [
  { key: 'Content-Security-Policy', value: `frame-ancestors ${frameAncestors.join(' ')}` },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
  // Loaded by Node at runtime instead of being bundled: native addon (canvas), files resolved
  // relative to the package (pglite, pdfjs-dist, pdfkit).
  serverExternalPackages: ['@electric-sql/pglite', '@napi-rs/canvas', 'pdfjs-dist', 'pdfkit'],
  allowedDevOrigins: ['127.0.0.1', '**.replit.dev', '**.repl.co', ...(replitDevDomain ? [replitDevDomain] : [])],
  experimental: {
    serverActions: {
      // Hosts allowed to call Server Actions when a proxy does not forward the public host.
      allowedOrigins: [...list(process.env.REPLIT_DOMAINS), ...list(process.env.APP_ALLOWED_ORIGINS)],
      bodySizeLimit: '2mb',
    },
  },
};

export default nextConfig;
