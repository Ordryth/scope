import dynamic from 'next/dynamic';
import Link from 'next/link';
import type { Identity } from '../lib/api';

const Usage = dynamic(() => import('../features/usage').then((module) => module.Usage), {
  ssr: false,
});

export default function UsagePage({ me }: { me?: Identity }) {
  if (me?.user?.role === 'member' || me?.user?.role === 'viewer')
    return <Link className="button" href="/team">View your usage</Link>;
  return <Usage />;
}
