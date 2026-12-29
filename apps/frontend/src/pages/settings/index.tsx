import dynamic from 'next/dynamic';
export default dynamic(
  () => import('../../features/marketplace').then((module) => module.Preferences),
  { ssr: false },
);
