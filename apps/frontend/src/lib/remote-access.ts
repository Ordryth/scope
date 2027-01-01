import type { Identity } from './api';

export const accessLabels = { desktop: 'Desktop', ssh: 'SSH', jupyter: 'JupyterLab' } as const;
export type AccessMode = keyof typeof accessLabels;
export type SessionProvider = 'aws' | 'runpod' | 'desktop' | 'workstation';

export function workstationKeySlot(me?: Identity) {
  return me?.user ? 'scope.ssh-public-key:' + me.org.id + ':' + me.user.email : '';
}
