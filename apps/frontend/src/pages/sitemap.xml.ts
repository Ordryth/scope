import type { GetServerSideProps } from 'next';
import { publicPages, siteOrigin } from '../lib/seo';
import { readGpuCatalog } from '../server/public-catalog';

export const getServerSideProps: GetServerSideProps = async ({ res }) => {
  if (!siteOrigin) return { notFound: true };
  try {
    const { gpus } = await readGpuCatalog();
    const paths = [...Object.keys(publicPages), ...gpus.map(gpu => '/gpus/' + encodeURIComponent(gpu.type))];
    const entries = [...new Set(paths)].map(path => `  <url><loc>${siteOrigin}${path}</loc></url>`);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.end(['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...entries, '</urlset>'].join('\n'));
    return { props: {} };
  } catch {
    res.statusCode = 503;
    res.setHeader('Retry-After', '60');
    res.end('GPU catalog temporarily unavailable');
    return { props: {} };
  }
};

export default function Sitemap() { return null; }
