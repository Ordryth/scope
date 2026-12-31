import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { preferences } from './routing.js';

const path = join(homedir(),'.gpu-mcp','config.json');
const schema = z.object({
  preferences:z.object(preferences).partial().strict().optional(),
  storage:z.object({output_dir:z.string().min(1)}).strict().optional(),
}).strict();
export async function localConfig() {
  try {
    return schema.parse(JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,'')));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw Error('Check ' + path + '. It accepts preferences and storage.output_dir. Configure provider credentials on your runner.');
  }
}
export async function initLocalConfig() {
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  try {
    await writeFile(path,JSON.stringify({preferences:{},storage:{output_dir:'~/.gpu-mcp/outputs'}},null,2)+'\n',
      {flag:'wx',mode:0o600});
  } catch(e) {if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;}
  return localConfig();
}
export async function outputDirectory() {
  const raw = (await localConfig()).storage?.output_dir ?? '~/.gpu-mcp/outputs';
  const dir = raw.startsWith('~/') ? join(homedir(),raw.slice(2)) : raw;
  if (!isAbsolute(dir)) throw Error('storage.output_dir must be absolute or begin with ~/.');
  await mkdir(dir,{recursive:true,mode:0o700});
  return dir;
}
