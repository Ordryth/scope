import { z } from 'zod';

export const accessMode = z.enum(['desktop', 'ssh', 'jupyter']);
export const sshPublicKey = z.string().trim().max(2048)
  .regex(/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/]+={0,2}( [\x20-\x7e]+)?$/)
  .transform(key => key.split(' ').slice(0, 2).join(' '))
  .refine(key => {
    const [algorithm, encoded] = key.split(' ');
    const blob = Buffer.from(encoded!, 'base64');
    if (blob.length < 4) return false;
    const size = blob.readUInt32BE(0);
    return size === algorithm!.length && blob.subarray(4, 4 + size).toString() === algorithm &&
      blob.length >= 4 + size + 4 + 32;
  }, 'Enter a valid OpenSSH public key.');

export function localSshTools(alias: string) {
  return {
    sshAlias: alias,
    forwardCommand: `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8188:127.0.0.1:8188 ${alias}`,
    uploadCommand: `scp ./project.blend ${alias}:~/`,
    downloadCommand: `scp -r ${alias}:~/render ./render`,
  };
}

export function awsAccessModes(connection: { workstation: boolean; sshKeyName: string | null }): z.infer<typeof accessMode>[] {
  const modes: z.infer<typeof accessMode>[] = [];
  if (connection.workstation) modes.push('desktop');
  if (connection.sshKeyName) modes.push('ssh');
  modes.push('jupyter');
  return modes;
}

const tunnel = (region: string, instance: string, port: number) =>
  `aws ssm start-session --region ${region} --target ${instance} --document-name AWS-StartPortForwardingSession --parameters portNumber=${port},localPortNumber=${port}`;

export function awsAccess(region: string, instance: string, workstation: boolean, keyName: string | null) {
  const alias = 'scope-' + instance;
  const sshConfig = `Host ${alias}
  HostName ${instance}
  User ubuntu
  IdentityFile ~/.ssh/${keyName ?? 'scope-key'}.pem
  IdentitiesOnly yes
  ProxyCommand aws ssm start-session --region ${region} --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p`;
  return {
    jupyterUrl: 'http://localhost:8888/lab',
    tunnelCommand: tunnel(region, instance, 8888),
    shellCommand: `aws ssm start-session --region ${region} --target ${instance}`,
    consoleUrl: `https://console.aws.amazon.com/systems-manager/session-manager/start-session?region=${region}`,
    ...(workstation && {
      desktopUrl: 'http://localhost:6080/vnc.html?autoconnect=true',
      desktopTunnelCommand: tunnel(region, instance, 6080),
      desktopPasswordCommand: 'sudo cat /home/ubuntu/.local/state/scope/desktop-password',
    }),
    ...(keyName && { sshConfig, sshCommand: 'ssh ' + alias, sshKeyName: keyName,
      sshUser: 'ubuntu', sshHost: instance, sshPort: 22, ...localSshTools(alias) }),
  };
}
