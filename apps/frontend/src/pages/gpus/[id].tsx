import type { GetServerSideProps } from 'next';
import { readGpuDetail } from '../../server/public-catalog';

export { PublicMarketplace as default } from '../../features/public-marketplace';

export const getServerSideProps: GetServerSideProps = async ({ params, res }) => {
  try {
    const detail = await readGpuDetail(String(params?.id));
    if (!detail) return { notFound: true };
    return { props: { initialDetail: detail, fetchedAt: Date.now() } };
  } catch {
    res.statusCode = 503;
    res.setHeader('Retry-After', '60');
    return { props: {} };
  }
};
