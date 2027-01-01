import { useEffect, useState } from 'react';
import Link from 'next/link';
import { request } from '../lib/api';
import { tabStorage } from '../lib/browser-storage';

export default function JoinPage() {
  const [token, setToken] = useState('');
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    setToken(location.hash.slice(1) || tabStorage.getItem('scope.invite') || '');
    setReady(true);
  }, []);
  async function accept() {
    setPending(true);
    setError('');
    try {
      await request('/team/accept', 'POST', { token });
      tabStorage.removeItem('scope.invite');
      location.replace('/team');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not accept the invitation.');
      setPending(false);
    }
  }
  return <section className="page-head">
    <div><h1>Join workspace</h1>
      <p>Sign in with the email address the invitation was sent to.</p>
      {error && <p className="error" role="alert">{error}</p>}
      {ready && !token && <p role="alert">This invitation link is incomplete.</p>}
      {!!token && <button className="primary" type="button" disabled={pending} onClick={() => void accept()}>
        {pending ? 'Joining…' : 'Accept invitation'}</button>}
    </div>
    <Link className="button" href="/team">Team</Link>
  </section>;
}
