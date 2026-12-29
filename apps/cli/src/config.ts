import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const defaultApi = 'http://127.0.0.1:3000';
export const repositoryPattern =
  /^(\d{12}\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?)\/([a-z0-9]+(?:[._/-][a-z0-9]+)*)$/;
const schema = z
  .object({
    apiUrl: z.string().optional(),
    ecrRepository: z.string().regex(repositoryPattern).optional(),
    repositoryOrigin: z.string().optional(),
    auth: z.object({ origin: z.string(), key: z.string() }).optional(),
  })
  .strict();
export type Config = z.infer<typeof schema>;
export const configPath = () => join(homedir(), '.scope', 'config.json');

export function apiOrigin(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Enter the API origin, for example https://scope.example.com');
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  ) {
    throw new Error('Use an HTTPS API origin, or HTTP on localhost.');
  }
  return url.origin;
}

export async function readConfig(): Promise<Config> {
  const path = configPath();
  try {
    return schema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('Cannot read ' + path + '. Check the file permissions and JSON settings.');
  }
}
export async function saveConfig(config: Config) {
  const path = configPath();
  const temp = path + '.' + randomUUID();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await chmod(temp, 0o600);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
export const originFor = (config: Config) =>
  apiOrigin(process.env.SCOPE_API_URL ?? config.apiUrl ?? defaultApi);
export function repositoryFor(config: Config, origin: string) {
  return (config.repositoryOrigin ?? config.apiUrl ?? defaultApi) === origin
    ? config.ecrRepository
    : undefined;
}
export function authFor(config: Config, origin: string) {
  return process.env.SCOPE_API_KEY || (config.auth?.origin === origin ? config.auth.key : undefined);
}
