import type { GetServerSideProps } from 'next';
import { readGpuCatalog } from '../../server/public-catalog';

export { Market as default } from '../../features/marketplace';

export const getServerSideProps: GetServerSideProps = async () => {
  try {
    return { props: { initialCatalog: await readGpuCatalog() } };
  } catch {
    // The browser can retry the catalog independently when its API recovers.
    return { props: {} };
  }
};
