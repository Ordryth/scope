import type { GetServerSideProps } from 'next';
import { readGpuCatalog } from '../../server/public-catalog';

export { PublicMarketplace as default } from '../../features/public-marketplace';

export const getServerSideProps: GetServerSideProps = async () => {
  try {
    const initialCatalog = await readGpuCatalog();
    return { props: { initialCatalog, fetchedAt: Date.now() } };
  } catch {
    // The browser can retry the catalog independently when its API recovers.
    return { props: {} };
  }
};
