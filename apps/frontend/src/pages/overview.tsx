import dynamic from 'next/dynamic';

export default dynamic(() => import('../features/usage').then((module) => module.Overview), {
  ssr: false,
});
