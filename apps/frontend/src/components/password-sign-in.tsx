import { useState, type FormEvent } from 'react';
import { request } from '../lib/api';

export function PasswordSignIn() {
  const [signup, setSignup] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setPending(true);
    setError('');
    try {
      await request('/auth/' + (signup ? 'signup' : 'login'), 'POST', {
        email: form.get('email'),
        password: form.get('password'),
        ...(signup && form.get('name') && { name: form.get('name') }),
      });
      if (location.pathname === '/login') location.assign('/overview');
      else location.reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not sign in.');
      setPending(false);
    }
  }

  return (
    <>
      <form onSubmit={submit} className="signin-fields">
        {signup && <label>Name <input name="name" autoComplete="name" maxLength={255} /></label>}
        <label>Email <input name="email" type="email" autoComplete="email" maxLength={255} required /></label>
        <label>
          Password
          <input name="password" type="password" autoComplete={signup ? 'new-password' : 'current-password'}
            minLength={signup ? 12 : undefined} maxLength={128} required />
        </label>
        {signup && <small>Use at least 12 characters.</small>}
        {error && <p role="alert" className="error">{error}</p>}
        <button className="primary" type="submit" disabled={pending}>
          {pending ? 'Please wait…' : signup ? 'Create account' : 'Sign in'}
        </button>
      </form>
      <button type="button" disabled={pending} onClick={() => { setSignup(!signup); setError(''); }}>
        {signup ? 'Use an existing account' : 'Sign up'}
      </button>
    </>
  );
}
