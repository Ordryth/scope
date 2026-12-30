import Head from 'next/head';
import { brand } from '../lib/brand';
import { isPublicPage, publicPages, siteOrigin } from '../lib/seo';

export function PageMetadata({ route, gpu }: { route: string; gpu?: { type: string; name: string } }) {
  const detail = route === '/gpus/[id]' && gpu;
  const page = detail ? {
    title: `${detail.name} GPU pricing and cloud providers | SCOPE`,
    description: `Compare ${detail.name} GPU specifications and regional provider quotes. Check available spot and on-demand rates per GPU-hour.`,
  } : isPublicPage(route) ? publicPages[route] : undefined;
  const path = detail ? '/gpus/' + encodeURIComponent(detail.type) : route;
  const canonical = siteOrigin && page ? new URL(path, siteOrigin).href : undefined;
  const section = route.split('/')[1] || 'Workspace';
  const title = page?.title || (route === '/404' ? 'Page not found' : section.charAt(0).toUpperCase() + section.slice(1)) + ' | SCOPE';
  const image = canonical && new URL('/scope-social.png', canonical).href;
  return (
    <Head>
      <title>{title}</title>
      <meta name="robots" content={canonical ? 'index, follow, max-image-preview:large' : 'noindex, nofollow'} />
      {page && <meta name="description" content={page.description} />}
      {canonical && <link rel="canonical" href={canonical} />}
      {canonical && <meta property="og:url" content={canonical} />}
      {page && <meta property="og:type" content="website" />}
      {page && <meta property="og:site_name" content={brand.name} />}
      {page && <meta property="og:title" content={page.title} />}
      {page && <meta property="og:description" content={page.description} />}
      {image && <meta property="og:image" content={image} />}
      {image && <meta property="og:image:width" content="1200" />}
      {image && <meta property="og:image:height" content="630" />}
      {image && <meta property="og:image:alt" content="SCOPE — open-source GPU orchestration" />}
      {image && <meta name="twitter:card" content="summary_large_image" />}
      {route === '/' && canonical && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({
        '@context': 'https://schema.org', '@type': 'WebSite', name: brand.name,
        url: canonical, description: publicPages['/'].description, inLanguage: 'en',
      }).replace(/</g, '\\u003c') }} />}
    </Head>
  );
}
