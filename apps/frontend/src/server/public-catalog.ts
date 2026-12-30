import type { GpuCatalog, GpuDetail } from '../lib/api';

// Only anonymous, public catalog reads can be embedded in crawlable HTML.
async function catalogResponse(path: string) {
  const origin = process.env.API_URL || process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:3000';
  const response = await fetch(new URL('/v1/gpus' + path, origin), {
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok && response.status !== 404) throw new Error('GPU catalog HTTP ' + response.status);
  return response;
}

export async function readGpuCatalog(): Promise<GpuCatalog> {
  const response = await catalogResponse('');
  if (!response.ok) throw new Error('GPU catalog unavailable');
  return response.json();
}

export async function readGpuDetail(id: string): Promise<GpuDetail | null> {
  if (!/^[a-z0-9][a-z0-9-]{0,95}$/.test(id)) return null;
  const response = await catalogResponse('/' + id);
  return response.status === 404 ? null : response.json();
}
