import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const stage=mkdtempSync(join(tmpdir(),'scope-runner-src-'));
const archive=resolve('apps/api/dist/provider-runner.tar.gz');
const temporary=archive+'.'+process.pid+'.tmp';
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
  for(const file of ['.gitignore','LICENSE','NOTICE','BRAND-LICENSE.md','apps/cli/LICENSE','apps/cli/NOTICE','apps/cli/README.md','pnpm-workspace.yaml','pnpm-lock.yaml','package.json','tsconfig.base.json','packages/db/drizzle.config.ts',
    'apps/worker/gpu/checkpoint.py','deploy/marketplace/pools.example.json','deploy/marketplace/spot.md'])copy(file);
  for(const pkg of ['apps/api','apps/cli','apps/mcp','packages/db','packages/core','packages/desktop','packages/shared','packages/queue','packages/storage']){
    copy(pkg+'/package.json');copy(pkg+'/tsconfig.json');sources(pkg+'/src');
  }
  // Distribute the customer stack. Select source files explicitly: local Terraform
  // directories can also contain state, credentials, plans and account overrides.
  for (const name of ['main.tf','callback.tf','database.tf','dispatch.tf','hosted.tf','monitoring.tf',
    'outputs.tf','variables.tf','versions.tf','.terraform.lock.hcl','README.md','environments/dev.tfvars',
    'environments/prod.tfvars','modules/batch/launcher.mime']) copy('deploy/terraform/'+name);
  for (const module of ['batch','ecr','iam','networking','storage']) {
    const dir = 'deploy/terraform/modules/' + module;
    for (const item of readdirSync(dir, { withFileTypes: true }))
      if (item.isFile() && item.name.endsWith('.tf')) copy(join(dir, item.name));
  }
  for (const name of ['gpu/Dockerfile','gpu/run.py','smoke/gpu/Dockerfile','smoke/gpu/smoke.py']) copy('apps/worker/'+name);
  for (const context of ['gpu', 'smoke/gpu']) {
    for (const notice of ['LICENSE', 'NOTICE']) copy(notice, 'apps/worker/'+context+'/'+notice);
  }
  copy('deploy/provider-runner/RUNNER.md','RUNNER.md');
  for (const f of ['README.md','gateway.example.json','coreweave.yaml','gateway/agent.py','gateway/server.py','gateway/providers.py',
    'gateway/connect.html','gateway/viewer.js','image/Dockerfile','image/Dockerfile.dockerignore','image/session.sh',
    'image/bridge.py','image/install-art.sh','image/art-studio']) copy('deploy/desktop/'+f);
  mkdirSync('apps/api/dist',{recursive:true});
  execFileSync('tar',['-czf',temporary,'-C',stage,'.']);
  renameSync(temporary,archive);
}finally{
  rmSync(temporary,{force:true});
  rmSync(stage,{recursive:true,force:true});
}
