import type { NextConfig } from 'next';

const list = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

// The Replit workspace preview is served from https://<id>.<cluster>.replit.dev. That host has
// two labels in front of replit.dev, so the pattern must be `**.replit.dev` (`*.` matches one).
const replitDevDomain = process.env.REPLIT_DEV_DOMAIN;

const nextConfig: NextConfig = {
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
