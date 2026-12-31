import { PHASE_DEVELOPMENT_SERVER } from 'next/constants.js';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

function publicSiteOrigin(value) {
  if (!value) return '';
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('NEXT_PUBLIC_SITE_URL must be an HTTPS origin, e.g. https://scope.example.com');
  return url.origin;
}

export default (phase) => ({
  poweredByHeader: false,
  outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url)),
  ...(process.env.NEXT_STANDALONE === '1' ? { output: 'standalone' } : {}),
  distDir:
    process.env.NEXT_DIST_DIR || (phase === PHASE_DEVELOPMENT_SERVER ? '.next-dev' : '.next'),
  async redirects() {
    return [{ source: '/start', destination: '/', permanent: true }];
  },
  async headers() {
    const desktopFrames = (process.env.NEXT_PUBLIC_DESKTOP_FRAME_ORIGINS || '').split(',').map(s=>s.trim()).filter(Boolean).map(publicSiteOrigin);
    const api = process.env.NEXT_PUBLIC_API_URL || process.env.VITE_API_URL;
    const directApi = api && (process.env.NEXT_PUBLIC_AUTH_MODE || process.env.VITE_AUTH_MODE) !== 'session'
      ? new URL(api).origin : '';
    const production = phase !== PHASE_DEVELOPMENT_SERVER;
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
          ...(production ? [{
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data:", "font-src 'self'", ["connect-src 'self'", directApi].filter(Boolean).join(' '),
              ["frame-src 'self'", ...desktopFrames].join(' '),
              "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
            ].join('; '),
          }] : []),
          ...(production && publicSiteOrigin(process.env.NEXT_PUBLIC_SITE_URL) ? [
            { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
          ] : []),
        ],
      },
      { source: '/v1/:path*', headers: [{ key: 'Cache-Control', value: 'private, no-store' }] },
    ];
  },
  env: {
    NEXT_PUBLIC_SITE_URL: publicSiteOrigin(process.env.NEXT_PUBLIC_SITE_URL),
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL || process.env.VITE_API_URL || '',
    NEXT_PUBLIC_AUTH_MODE: process.env.NEXT_PUBLIC_AUTH_MODE || process.env.VITE_AUTH_MODE || 'key',
  },
});
