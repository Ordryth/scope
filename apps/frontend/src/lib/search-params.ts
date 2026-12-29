import { useRouter } from 'next/router';
export function useSearchParams() {
  const router = useRouter();
  const [path, search] = router.asPath.split('#')[0].split('?');
  const update = (values: Record<string, string>, options: { replace?: boolean } = {}) => {
    const query = new URLSearchParams(values).toString();
    return router[options.replace ? 'replace' : 'push'](
      query ? path + '?' + query : path,
      undefined,
      { shallow: true },
    );
  };
  return [new URLSearchParams(search), update] as const;
}
