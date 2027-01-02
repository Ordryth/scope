import dynamic from 'next/dynamic';
export default dynamic(
  () => import('../../features/workspace-settings').then((module) => module.WorkspaceSettings),
  { ssr: false },
);
