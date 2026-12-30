import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { brand } from '../lib/brand';
import Redirect from '../components/redirect';

export default function Home({ signedIn }: { signedIn: boolean }) {
  if (process.env.NEXT_PUBLIC_AUTH_MODE === 'session' && signedIn) return <Redirect href="/overview" />;
  return (
    <section className="home-intro" aria-labelledby="home-title">
      <img src={brand.logo} alt={brand.name} width={185} height={44} />
      <h1 id="home-title">Find a GPU for your next job.</h1>
      <p>
        Compare cloud GPU prices, then run a container in your own cloud account with SCOPE.
        Track its output, GPU time, and cost from the dashboard, CLI, or API.
      </p>
      <div className="home-actions">
        <Link className="button primary" href="/gpus">
          Browse GPUs <ArrowRight size={16} />
        </Link>
        <Link className="button" href="/overview">
          {signedIn ? 'Open workspace' : 'Sign in to workspace'}
        </Link>
        <Link className="button" href="/setup/cli">Install the CLI</Link>
      </div>
    </section>
  );
}
