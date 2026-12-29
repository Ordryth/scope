import dynamic from 'next/dynamic';
import Head from 'next/head';
import type { AppProps } from 'next/app';
import '../styles/globals.css';

const Dashboard = dynamic(() => import('../components/dashboard'), {
  ssr: false,
  loading: ({ error, retry }) => (
    <main className="content">
      <img src="/scope-wordmark.png" alt="SCOPE" width={118} height={28} />
      <p role="status">{error ? 'The dashboard could not load.' : 'Opening your dashboard…'}</p>
      {error && <button onClick={retry}>Retry</button>}
      <noscript>Enable JavaScript to use the dashboard.</noscript>
    </main>
  ),
});
export default function Application({ Component }: AppProps) {
  return (
    <>
      <Head>
        <title>SCOPE</title>
        <meta name="color-scheme" content="only light" />
        <link rel="icon" type="image/png" sizes="64x64" href="/scope-icon.png?v=dc3080f723" />
      </Head>
      <Dashboard Screen={Component} />
    </>
  );
}
