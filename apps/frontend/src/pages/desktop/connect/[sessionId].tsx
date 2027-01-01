import { useRouter } from 'next/router';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { request } from '../../../lib/api';
export default function Connect() {
  const { sessionId, download } = useRouter().query;
  const [error, setError] = useState('');
  const ticket = useRef<{ id: string; request: Promise<{ connectUrl: string }> }>();
  useEffect(() => {
    if (typeof sessionId !== 'string') return;
    let active = true;
    if (ticket.current?.id !== sessionId)
      ticket.current = {
        id: sessionId,
        request: request<{ connectUrl: string }>(
          '/desktop/sessions/' + encodeURIComponent(sessionId) + '/connect',
          'POST',
        ),
      };
    ticket.current.request
      .then(({ connectUrl }) => {
        if (!active) return;
        const url = new URL(connectUrl);
        window.location.replace(url.href + (download === '1' ? '.download' : ''));
      })
      .catch((e: Error) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [sessionId, download]);
  return (
    <section>
      <h1>Connecting to your desktop</h1>
      <p role="status">{error || 'Opening the secure viewer…'}</p>
      <Link href="/desktop">Return to desktops</Link>
    </section>
  );
}
