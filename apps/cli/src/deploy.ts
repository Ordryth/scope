import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ApiError, client, type Deployment } from './api.js';
import { readConfig, repositoryFor, repositoryPattern } from './config.js';
import { clean } from './jobs.js';
import { gpu, gpuCount, project } from './project.js';

async function command(bin: string, args: string[], password?: Buffer, capture = false): Promise<Buffer> {
  const child = spawn(bin, args, {
    shell: false,
    stdio: [password ? 'pipe' : 'ignore', capture ? 'pipe' : 'inherit', 'inherit'],
  });
  const chunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stdin?.on('error', () => {
    /* The process exit reports a rejected login. */
  });
  child.stdin?.end(password);
  return new Promise((ok, fail) => {
    child.once('error', (e) =>
      fail(new Error('Cannot start ' + bin + '. Install it and check PATH. ' + e.message)),
    );
    child.once('close', (code) =>
      code === 0
        ? ok(Buffer.concat(chunks))
        : fail(new Error(bin + ' ' + args[0] + ' failed (exit ' + code + '). See the message above.')),
    );
  });
}
export async function deploy(options: { gpu?: string; gpuCount?: number; repository?:string; connection?:string }, execute = command) {
  const spec = await project();
  const choice = gpu.safeParse(options.gpu ?? spec.gpu);
  if (!choice.success) throw new Error('Unknown GPU. Choose ' + gpu.options.join(', ') + '.');
  const count = gpuCount.optional().safeParse(options.gpuCount ?? spec.gpuCount);
  if (!count.success) throw new Error('GPU count must be a whole number between 1 and 256.');
  const dockerfile = resolve(spec.container.dockerfile);
  if (!(await stat(dockerfile).catch(() => undefined))?.isFile())
    throw new Error('Dockerfile not found: ' + dockerfile);
  const api = await client();
  const identity = await api.me();
  const repo = options.repository ?? repositoryFor(await readConfig(), api.origin) ?? identity.ecrRepository;
  const parsed = repo && repositoryPattern.exec(repo);
  const remoteRegistry = repo && /^(?:[a-z0-9-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9-]+|[a-z0-9]+\.azurecr\.io|(?:docker\.io|ghcr\.io)\/[a-z0-9]+(?:[._-][a-z0-9]+)*)\/[a-z0-9]+(?:[._/-][a-z0-9]+)*$/.test(repo);
  if (!parsed && !remoteRegistry)
    throw new Error('Supply an ECR, Artifact Registry, ACR, Docker Hub or GHCR image path using --repository.');
  const existing = await api.find(spec.name);
  const image = repo + ':model-' + randomUUID();
  console.log('Building ' + spec.name + ' for linux/amd64');
  await execute('docker', [
    'buildx',
    'build',
    '--platform',
    'linux/amd64',
    '--load',
    '--provenance=false',
    '-f',
    dockerfile,
    '-t',
    image,
    '.',
  ]);
  console.log('Pushing ' + image);
  if (parsed) {
    const password = await execute('aws',['ecr','get-login-password','--region',parsed[2]!],undefined,true);
    try { await execute('docker',['login','--username','AWS','--password-stdin',parsed[1]!],password); }
    finally { password.fill(0); }
  }
  await execute('docker', ['push', image]);
  const manifest = await execute('docker', ['buildx', 'imagetools', 'inspect', image], undefined, true);
  const digest = /^Digest:[ \t]+(sha256:[0-9a-f]{64})[ \t]*\r?$/m.exec(manifest.toString('utf8'))?.[1];
  if (!digest) throw new Error('Cannot resolve the pushed registry manifest digest for ' + image + '. Deployment was not saved.');
  const pinnedImage = repo + '@' + digest;
  const body = {
    name: spec.name,
    containerImage: pinnedImage,
    gpuType: choice.data === 'a100' ? 'a100-40gb' : choice.data,
    ...(count.data !== undefined && { gpuCount: count.data }),
    timeoutSeconds: spec.timeout,
    minWorkers: spec.scaling.min,
    maxWorkers: spec.scaling.max,
  };
  const update = (id: string) =>
    api.request<Deployment>('/deployments/' + encodeURIComponent(id), 'PATCH', body);
  let result;
  if (existing) result = await update(existing.id);
  else {
    try {
      result = await api.request<Deployment>('/deployments', 'POST', body);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      const concurrent = await api.find(spec.name);
      if (!concurrent) throw error;
      result = await update(concurrent.id);
    }
  }
  console.log('Registered ' + clean(result.name) + ' (' + result.id + ') with image ' + pinnedImage);
  try {
    const { connections } = await api.request<{ connections: { id: string; name: string; status: string }[] }>('/cloud-connections');
    const selected = options.connection ? connections.filter(c => c.id === options.connection) : connections.filter(c => c.status === 'verified');
    if (!selected.length) console.log(options.connection ? 'Connection unavailable in this workspace.' : 'No verified workspace connections to check.');
    for (const c of selected) {
      try {
        const { approved } = await api.request<{ approved: boolean }>('/cloud-connections/' + encodeURIComponent(c.id) + '/image-approval?' + new URLSearchParams({ image: pinnedImage }));
        console.log(clean(c.name) + (approved ? ': image approved.' : ': image not approved. Add this exact image to the runner trustedImages list.'));
      } catch (err) {
        console.log(clean(c.name) + ': approval unavailable. ' + clean(err instanceof Error ? err.message : String(err)));
      }
    }
  } catch (err) {
    console.log('Workspace image approval unavailable. ' + clean(err instanceof Error ? err.message : String(err)));
  }
}
