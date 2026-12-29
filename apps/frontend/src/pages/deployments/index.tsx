import dynamic from 'next/dynamic';
export default dynamic(
  () => import('../../features/workloads').then((module) => module.Deployments),
  { ssr: false },
);
