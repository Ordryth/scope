import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const stage=mkdtempSync(join(tmpdir(),'scope-runner-src-'));
function copy(source,target=source){
  mkdirSync(dirname(join(stage,target)),{recursive:true});
  copyFileSync(source,join(stage,target));
}
function sources(path){
  for(const item of readdirSync(path,{withFileTypes:true})){
    if(item.isDirectory())sources(join(path,item.name));
    else if(item.isFile() && /\.(ts|py|json|sql)$/.test(item.name))copy(join(path,item.name));
  }
}
try{
  for(const file of ['LICENSE','pnpm-workspace.yaml','pnpm-lock.yaml','package.json','tsconfig.base.json','packages/db/drizzle.config.ts',
    'apps/worker/gpu/checkpoint.py','deploy/marketplace/pools.example.json'])copy(file);
  for(const pkg of ['apps/api','apps/cli','packages/db','packages/core','packages/shared','packages/queue','packages/storage']){
    copy(pkg+'/package.json');copy(pkg+'/tsconfig.json');sources(pkg+'/src');
  }
  copy('deploy/provider-runner/RUNNER.md','RUNNER.md');
  mkdirSync('apps/api/dist',{recursive:true});
  execFileSync('tar',['-czf',resolve('apps/api/dist/provider-runner.tar.gz'),'-C',stage,'.']);
}finally{rmSync(stage,{recursive:true,force:true});}
