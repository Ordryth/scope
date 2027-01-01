import Head from 'next/head';
import type { AppProps } from 'next/app';
import Dashboard from '../components/dashboard';
import { PageMetadata } from '../components/page-metadata';
import '../styles/globals.css';

export default function Application({ Component, pageProps, router }: AppProps) {
  return (
    <>
      <Head>
        <meta name="color-scheme" content="only light" />
        <link rel="icon" type="image/png" sizes="64x64" href="/scope-icon.png?v=1f3f8e2725" />
      </Head>
      <PageMetadata route={router.pathname} gpu={pageProps.initialDetail} />
      {['/404', '/500', '/_error', '/desktop/view/[sessionId]'].includes(router.pathname)
        ? <Component {...pageProps} />
        : <Dashboard>{session => <Component {...pageProps} {...session} />}</Dashboard>}
    </>
  );
}
