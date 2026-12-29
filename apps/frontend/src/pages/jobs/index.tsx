import dynamic from 'next/dynamic';
export default dynamic(() => import('../../features/workloads').then((module) => module.Jobs), {
  ssr: false,
});
