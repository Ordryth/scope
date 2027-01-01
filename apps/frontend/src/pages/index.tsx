import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { ArrowRight, Search } from 'lucide-react';
import { brand } from '../lib/brand';
import Redirect from '../components/redirect';
import styles from '../styles/home.module.css';

export default function Home({ signedIn }: { signedIn: boolean }) {
  const router = useRouter();
  const [query, setQuery] = useState('');
  if (signedIn) return <Redirect href="/overview" />;
  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const term = query.trim();
    void router.push(term ? { pathname: '/gpus', query: { q: term } } : '/gpus');
  }
  return (
    <>
      <section className={styles.hero} aria-labelledby="home-title">
        <img src="/scope-logo.png" alt="" width={123} height={74} />
        <h1 id="home-title">Find your next GPU.</h1>
        <p>Compare cloud GPU prices and launch a machine in your own account.</p>
        <form role="search" aria-label="GPU catalog" className={styles.search} onSubmit={search}>
          <Search size={20} aria-hidden="true" />
          <input type="search" aria-label="GPU model" placeholder="Search GPUs, for example H100"
            name="q" value={query} onChange={event => setQuery(event.target.value)} maxLength={100} />
          <button type="submit" className="primary">Search <ArrowRight size={15} aria-hidden="true" /></button>
        </form>
        <div className={styles.models} aria-label="Popular GPU models">
          {['H100', 'A100', 'RTX 4090'].map(model => (
            <Link key={model} href={{ pathname: '/gpus', query: { q: model } }}>{model}</Link>
          ))}
        </div>
        <div className={styles.heroActions}>
          <Link href="/gpus">Browse GPUs <ArrowRight size={15} /></Link>
          <Link href="/overview">Open workspace <ArrowRight size={15} /></Link>
        </div>
      </section>
      <footer className={styles.footer}>
        <Link href="/setup/cli">Install the CLI</Link>
        <Link href="/setup/mcp">MCP</Link>
        <a href={brand.links[1].url}>GitHub</a>
      </footer>
    </>
  );
}
