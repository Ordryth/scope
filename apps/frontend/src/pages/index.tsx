import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { brand } from '../lib/brand';
import Redirect from '../components/redirect';

export default function Home({ signedIn }: { signedIn: boolean }) {
  if (process.env.NEXT_PUBLIC_AUTH_MODE === 'session' && signedIn) return <Redirect href="/overview" />;
  return (
    <section className="home-intro" aria-labelledby="home-title">
      <picture>
        <source media="(prefers-reduced-motion: reduce)" srcSet="/scope-logo.png" />
        <img src="/cat-logo-animated.svg" alt={brand.name} width={108} height={68} />
      </picture>
      <h1 id="home-title">Find a GPU for your next job.</h1>
      <p>
        SCOPE is free. Compare GPU prices and run a container in your own cloud account.
        Your provider bills you directly for the resources you use.
      </p>
      <div className="home-actions">
        <Link className="button primary" href="/gpus">
          Browse GPUs <ArrowRight size={16} />
        </Link>
        <Link className="button" href="/overview">
          {signedIn ? 'Open workspace' : 'Sign in to workspace'}
        </Link>
        <Link className="button" href="/setup/cli">Install the CLI</Link>
        <Link className="button" href="/setup/mcp">Connect Claude or ChatGPT</Link>
      </div>
    </section>
  );
}
