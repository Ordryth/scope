import dynamic from 'next/dynamic';
export default dynamic(() => import('../../features/cli-setup').then((module) => module.CliSetup), {
  ssr: false,
});
