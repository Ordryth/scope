import dynamic from 'next/dynamic';
export default dynamic(() => import('../features/marketplace').then((module) => module.Pricing), {
  ssr: false,
});
