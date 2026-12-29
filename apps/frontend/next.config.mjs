import { PHASE_DEVELOPMENT_SERVER } from 'next/constants.js';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

export default (phase) => ({
  outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url)),
  ...(process.env.NEXT_STANDALONE === '1' ? { output: 'standalone' } : {}),
  distDir:
    process.env.NEXT_DIST_DIR || (phase === PHASE_DEVELOPMENT_SERVER ? '.next-dev' : '.next'),
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
      { source: '/v1/:path*', headers: [{ key: 'Cache-Control', value: 'private, no-store' }] },
    ];
  },
  env: {
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL || process.env.VITE_API_URL || '',
    NEXT_PUBLIC_AUTH_MODE: process.env.NEXT_PUBLIC_AUTH_MODE || process.env.VITE_AUTH_MODE || 'key',
    NEXT_PUBLIC_BILLING_URL:
      process.env.NEXT_PUBLIC_BILLING_URL || process.env.VITE_BILLING_URL || '',
  },
});
