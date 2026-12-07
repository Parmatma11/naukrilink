import handler from './.open-next/worker.js';

const CANONICAL_ORIGIN = 'https://www.govtjob.site';
const REVALIDATE_PATHS = [
  '/',
  '/sitemap.xml',
  '/category/latest-jobs',
  '/category/admit-card',
  '/category/results',
  '/category/answer-key',
  '/category/syllabus',
  '/category/admission',
  '/category/certificate-verification',
  '/category/important',
];

function isPublicCacheableRequest(request, url) {
  if (request.method !== 'GET') return false;
  if (url.pathname.startsWith('/api/')) return false;
  if (url.pathname.startsWith('/search')) return false;
  if (url.pathname.startsWith('/_next/')) return false;
  if (url.pathname === '/' && url.searchParams.has('q')) return false;

  // Never serve or store HTML cache entries for Next.js RSC / client-router prefetch requests.
  if (
    request.headers.has('rsc') ||
    request.headers.has('next-router-state-tree') ||
    request.headers.has('next-router-prefetch') ||
    request.headers.has('next-router-segment-prefetch')
  ) {
    return false;
  }

  return true;
}

function buildCacheKey(url) {
  // Normalize origin & strip tracking query params (utm_*, fbclid, etc.) so hits share one cache entry.
  return new Request(`${CANONICAL_ORIGIN}${url.pathname}`, { method: 'GET' });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cache = typeof caches !== 'undefined' ? caches.default : null;
    const cacheable = cache !== null && isPublicCacheableRequest(request, url);
    const cacheKey = cacheable ? buildCacheKey(url) : null;

    if (cacheKey) {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const headers = new Headers(cached.headers);
        headers.set('x-edge-cache', 'HIT');
        if ((headers.get('content-type') || '').includes('text/html')) {
          headers.set('vary', 'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch');
        }
        return new Response(cached.body, {
          status: cached.status,
          statusText: cached.statusText,
          headers,
        });
      }
    }

    const response = await handler.fetch(request, env, ctx);

    // When /api/revalidate succeeds, purge cached homepage, categories, and sitemap from edge cache.
    if (cache && url.pathname === '/api/revalidate' && response.status === 200) {
      const specificPath = url.searchParams.get('path');
      const paths = specificPath ? [specificPath] : REVALIDATE_PATHS;
      ctx.waitUntil(
        Promise.all(paths.map((p) => cache.delete(new Request(`${CANONICAL_ORIGIN}${p}`, { method: 'GET' })))).catch(() => {})
      );
    }

    const contentType = response.headers.get('content-type') || '';
    const cacheControl = response.headers.get('cache-control') || '';
    const isHtml = contentType.includes('text/html');
    const isSitemap = url.pathname === '/sitemap.xml' && contentType.includes('xml');

    if (cacheable && response.status === 200 && (isHtml || isSitemap)) {
      const headers = new Headers(response.headers);

      if (isSitemap) {
        headers.set('cache-control', 'public, max-age=300, s-maxage=1800, stale-while-revalidate=300');
      } else if (cacheControl.includes('no-store')) {
        // Next.js sets `Cache-Control: private, no-cache, no-store` on dynamic HTML routes,
        // which disables browser back/forward cache (bfcache). Replace `no-store` on public
        // GET HTML responses with short edge/browser caching so bfcache works while fresh
        // scraped jobs still appear within minutes.
        headers.set('cache-control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=60');
      }

      if (!headers.has('set-cookie')) {
        // Store a clean copy without Next.js RSC Vary headers so caches.default matches subsequent GETs.
        const cacheHeaders = new Headers(headers);
        cacheHeaders.delete('vary');
        const responseToStore = new Response(response.clone().body, {
          status: response.status,
          statusText: response.statusText,
          headers: cacheHeaders,
        });
        ctx.waitUntil(cache.put(cacheKey, responseToStore).catch(() => {}));
        headers.set('x-edge-cache', 'MISS');
      }

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    return response;
  },
};
