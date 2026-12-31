import { build } from 'esbuild';
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const root = fileURLToPath(new URL('../',import.meta.url));
const manifest = createRequire(import.meta.url)('../package.json');
const staging = await mkdtemp(join(tmpdir(),'scope-gpu-mcp-'));
try {
  const dependencies = { ...manifest.dependencies };
  delete dependencies['@scope/cli'];
  await build({entryPoints:[join(root,'src/index.ts')],outfile:join(staging,'index.js'),platform:'node',
    target:'node20',format:'esm',bundle:true,external:Object.keys(dependencies),
    alias:{'@scope/cli/dist/api.js':join(root,'../cli/src/api.ts'),'@scope/cli/dist/config.js':join(root,'../cli/src/config.ts')}});
  await writeFile(join(staging,'package.json'),JSON.stringify({name:manifest.name,version:manifest.version,
    description:'SCOPE multi-cloud GPU tools for MCP clients',type:'module',license:'Apache-2.0',
    engines:{node:'>=20.19'},bin:{'scope-mcp':'index.js','gpu-mcp':'index.js'},dependencies},null,2));
  for (const file of ['LICENSE','NOTICE']) await copyFile(join(root,'../..',file),join(staging,file));
  await copyFile(join(root,'README.md'),join(staging,'README.md'));
  const dest = process.argv.includes('--dashboard') ? join(root,'../frontend/public/downloads') : join(root,'dist');
  await mkdir(dest,{recursive:true});
  // pnpm exposes its JS entry point in npm_execpath on every supported OS.
  execFileSync(process.execPath,[process.env.npm_execpath,'pack'],{cwd:staging,stdio:'inherit'});
  const archive = 'scope-mcp-' + manifest.version + '.tgz';
  await rename(join(staging,archive),join(dest,archive));
} finally { await rm(staging,{recursive:true,force:true}); }
