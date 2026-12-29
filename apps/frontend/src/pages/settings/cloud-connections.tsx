import dynamic from 'next/dynamic';
export default dynamic(
  () => import('../../features/cloud-connections').then((module) => module.Connections),
  { ssr: false },
);
