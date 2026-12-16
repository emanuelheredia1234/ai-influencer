import type { MetadataRoute } from 'next';

/**
 * The landing page at `/` is public and may be indexed. The console, the API, sign-in and
 * one-time links are private: keep crawlers out of them.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: ['/app', '/api/', '/invite/', '/login', '/register'] }],
  };
}
