import { useRouter } from 'next/router';
import { DesktopSession } from '../../features/desktop';
export default function SessionPage() {
  const { sessionId } = useRouter().query;
  return typeof sessionId === 'string' ? <DesktopSession id={sessionId} /> : null;
}
