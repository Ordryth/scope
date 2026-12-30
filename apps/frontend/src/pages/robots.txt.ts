import type { GetServerSideProps } from 'next';
import { siteOrigin } from '../lib/seo';

export const getServerSideProps: GetServerSideProps = async ({ res }) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end(siteOrigin
    ? `User-agent: *\nDisallow: /v1/\nDisallow: /_next/data/\nSitemap: ${siteOrigin}/sitemap.xml\n`
    : 'User-agent: *\nDisallow: /\n');
  return { props: {} };
};

export default function Robots() { return null; }
