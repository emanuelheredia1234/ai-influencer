import type { MetadataRoute } from 'next';

/** The console, the API and one-time links are private: keep crawlers out of them. */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', disallow: ['/app', '/api/', '/invite/', '/login', '/register'] }],
  };
}
