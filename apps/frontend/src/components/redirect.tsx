import { useRouter } from 'next/router';
import { useEffect } from 'react';
export default function Redirect({ href = '/' }: { href?: string }) {
  const router = useRouter();
  useEffect(() => {
    void router.replace(href);
  }, [router, href]);
  return null;
}
