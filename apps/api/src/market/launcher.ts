import { z } from 'zod';
import { readFileSync, existsSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
const built = new URL('./checkpoint.py', import.meta.url);
const source = existsSync(built) ? built : new URL('../../../worker/gpu/checkpoint.py', import.meta.url);
export const transport = deflateSync(readFileSync(source)).toString('base64');
export const runSpec = z.object({
  id: z.string().uuid(),
  executionId: z.string().uuid().optional(),
  checkpoint: z
    .object({
      provider: z.string(),
      spot: z.boolean(),
      prefix: z.string(),
      interval: z.number(),
      resume: z.string().optional(),
      store: z.object({
        provider: z.enum(['s3', 'gcs', 'blob']),
        bucket: z.string(),
        region: z.string().optional(),
        account: z.string().optional(),
      }),
    })
    .optional(),
  org: z.string().uuid(),
  image: z.string().min(1),
  command: z.array(z.string()).optional(),
  maxHourlyMicros: z.number().int().positive().optional(),
  env: z.record(z.string(), z.string()),
  timeout: z.number().int().positive(),
  gpu: z.string(),
  cards: z.number().int().positive(),
});
export type RunSpec = z.output<typeof runSpec>;
export interface Upload {
  archive: string;
  receipt: string;
  blob: boolean;
}
export const objectKey = (s: RunSpec) => [s.org, s.id, s.executionId, 'output.tar'].filter(Boolean).join('/');

// The trusted VM process owns upload URLs. The child receives only model inputs and assigned devices.
export function hostScript(spec: RunSpec, upload: Upload) {
  const payload = Buffer.from(JSON.stringify({ ...spec, ...upload })).toString('base64');
  return `#!/bin/bash
exec python3 - <<'SCOPE_PY'
import base64, hashlib, json, os, re, subprocess, tempfile, time, urllib.request
s = json.loads(base64.b64decode('${payload}'))
name = 'scope-' + s['id']
def put(url, data, size):
    headers = {'Content-Length': str(size)}
    if s['blob']: headers['x-ms-blob-type'] = 'BlockBlob'
    with urllib.request.urlopen(urllib.request.Request(url, data=data, method='PUT', headers=headers), timeout=180) as response:
        return response.status
checkpoint = s.get('checkpoint')
watcher = None
work = tempfile.TemporaryDirectory()
helper = os.path.join(work.name, 'checkpoint.py')
config = os.path.join(work.name, 'settings.json')
marker = os.path.join(work.name, 'interrupted')
if checkpoint:
    import zlib
    with open(helper,'wb') as f: f.write(zlib.decompress(base64.b64decode('${spec.checkpoint ? transport : ''}')))
    with open(config,'w') as f: json.dump(checkpoint,f)
    s['env'].update(SCOPE_CHECKPOINT_DIR='/checkpoint', SCOPE_RESUME_FILE='/checkpoint/resume.tar.gz' if checkpoint.get('resume') else '')
start = int(time.time()*1000)
result = {'start': start, 'success': False}
deadline = time.monotonic() + s['timeout']
def cmd(args, **kwargs):
    return subprocess.run(args, check=True, timeout=max(1, deadline-time.monotonic()), **kwargs)
def gpu_kind(name, memory):
    name = name.lower()
    if 'a100' in name:
        return 'a100-80gb' if int(memory) > 60000 else 'a100-40gb'
    if 'v100' in name:
        return 'v100-32gb' if int(memory) > 22000 else 'v100-16gb'
    if 'h100' in name and 'nvl' in name:
        return 'h100-nvl'
    if 'quadro' in name and 'rtx' in name and '6000' in name:
        return 'quadro-rtx-6000'
    for size in ('4500', '6000'):
        if 'rtx' in name and 'pro' in name and size in name:
            return 'rtx-pro-' + size
    tokens = re.findall('[a-z]+[0-9]+[a-z]*', name)
    return next((model for model in ('gh200', 'a6000', 'gb300', 'gb200', 'b300', 'b200', 'l40s', 'l40', 'a10g', 'a10', 'h200', 'h100', 'l4', 't4', 'p4') if model in tokens), '')
try:
    lines = cmd(['nvidia-smi','--query-gpu=name,memory.total','--format=csv,noheader,nounits'], capture_output=True, text=True).stdout.splitlines()
    if len(lines) != s['cards'] or any(gpu_kind(*x.split(',')) != s['gpu'] for x in lines):
        raise ValueError('Assigned hardware differs from locked offer')
    cmd(['docker','pull','--',s['image']])
    args = ['docker','create','--name',name,'--network','none','--gpus','all','--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','512','--volume','/output']
    if checkpoint: args.extend(['--volume','/checkpoint'])
    for k,v in s['env'].items(): args.extend(['--env',k+'='+v])
    cmd(args + ['--',s['image']] + s.get('command', []))
    if checkpoint and checkpoint.get('resume'): cmd(['python3',helper,'restore',config,name,marker])
    if checkpoint and checkpoint['spot']: watcher=subprocess.Popen(['python3',helper,'watch',config,name,marker])
    cmd(['docker','start','-a',name])
    if cmd(['docker','inspect','--format','{{.State.ExitCode}}',name], capture_output=True,text=True).stdout.strip() != '0':
        raise ValueError('Model exited unsuccessfully')
    with tempfile.TemporaryFile() as f:
        cmd(['docker','cp',name+':/output/.','-'],stdout=f)
        size=f.tell()
        if size > 4*1024**3: raise ValueError('Output exceeds 4 GiB')
        f.seek(0)
        put(s['archive'],f,size)
    result.update(success=True,size=size)
except Exception as error:
    result['error'] = type(error).__name__ + (' (exit '+str(error.returncode)+')' if isinstance(error,subprocess.CalledProcessError) else '')
finally:
    if watcher and watcher.poll() is None: watcher.kill(); watcher.wait()
    result['interrupted'] = os.path.exists(marker)
    try:
        with tempfile.TemporaryFile() as log:
            subprocess.run(['docker','logs','--tail','1000',name],stdout=log,stderr=subprocess.STDOUT,timeout=15)
            log.seek(max(0,log.tell()-60000))
            result['logs']=log.read().decode(errors='replace')
    except (OSError,subprocess.SubprocessError): pass
    subprocess.run(['docker','rm','-fv',name], check=False, timeout=60,stdout=subprocess.DEVNULL)
    result['end'] = int(time.time()*1000)
    body=json.dumps(result).encode()
    put(s['receipt'],body,len(body))
if not result['success']: raise SystemExit(1)
SCOPE_PY`;
}
