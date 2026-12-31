import { mkdir, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Api } from '@scope/cli/dist/api.js';
import { outputDirectory } from './config.js';

async function directory(name: string) {
  const path = join(homedir(),'.gpu-mcp',name);
  await mkdir(path,{recursive:true,mode:0o700});
  return path;
}
export async function savePairing(id:string, value:unknown) {
  const path = join(await directory('providers'),id + '.json');
  const file = await open(path,'wx',0o600);
  try { await file.writeFile(JSON.stringify(value,null,2)); } finally { await file.close(); }
  return path;
}
export async function saveOutput(api: Api, job:string, link:{local?:boolean;url?:string}) {
  const dir = await outputDirectory();
  const path = join(dir,job + '-' + randomUUID() + '.tar');
  const tmp = path + '.part';
  let response:Response;
  if (link.local) response = await api.localOutput(job);
  else {
    const url = new URL(link.url ?? '');
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !/(?:^|\.)(?:amazonaws\.com(?:\.cn)?|storage\.googleapis\.com|blob\.core\.windows\.net)$/.test(url.hostname))
      throw Error('Open the provider download URL in your browser for this storage host.');
    response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(300000)});
  }
  if (!response.ok || !response.body) throw Error('Output download failed with HTTP ' + response.status);
  const file = await open(tmp,'wx',0o600);
  try {
    try {
      let size = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const {done,value} = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 4*1024**3) throw Error('Download exceeds the 4 GiB output limit.');
          await file.writeFile(value);
        }
      } finally {await reader.cancel();}
    } finally {await file.close();}
    await rename(tmp,path);
  } catch (e) {await rm(tmp,{force:true}); throw e;}
  return path;
}
