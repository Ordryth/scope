import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="content">
      <h1>Page not found</h1>
      <p>This address does not match a SCOPE page.</p>
      <Link className="link" href="/gpus">Browse GPU marketplace</Link>
    </main>
  );
}
