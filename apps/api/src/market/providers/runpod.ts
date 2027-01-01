import type { RemotePool } from '../config.js';
import { HttpError, resourceName, type Executor, type Observation } from './contract.js';
import type { RunSpec, Upload } from '../launcher.js';

type Pool = Extract<RemotePool, { provider: 'runpod' }>;
interface Pod { id: string; name: string; status: string; startedAt?: string }
interface Gpu {
  id: string; name: string; memory: number; manufacturer: string; price?: { secure?: number };
  maxCount?: { secure?: number }; dataCenters?: { id: string; availability: string }[];
}
export async function requestRunpod<T>(token: string, path: string, method = 'GET', body?: unknown, key?: string): Promise<T> {
  const response = await fetch('https://api.runpod.io/v2' + path, {
    method, redirect:'error', signal:AbortSignal.timeout(30000),
    headers:{ Authorization:'Bearer ' + token, 'Content-Type':'application/json', ...(key && {'Idempotency-Key':key}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new HttpError(response.status);
  return response.status === 204 ? undefined as T : await response.json() as T;
}
function runnerToken() {
  const token = process.env.RUNPOD_API_KEY;
  if (!token) throw Error('Set RUNPOD_API_KEY on the RunPod runner.');
  return token;
}
function request<T>(path: string, method?: string, body?: unknown, key?: string) {
  return requestRunpod<T>(runnerToken(), path, method, body, key);
}
export async function podCatalog(count = 1, token = runnerToken(), minCudaVersion?: string) {
  const query = new URLSearchParams({ include: 'AVAILABILITY', product: 'POD', cloud: 'SECURE', count: String(count) });
  if (minCudaVersion) query.set('minCudaVersion', minCudaVersion);
  return (await requestRunpod<{gpus:Gpu[]}>(token, '/catalog/gpus?' + query)).gpus;
}
export async function podRate(p: Pool) {
  const gpu = (await podCatalog(p.cards)).find(g => g.id === p.instanceType);
  const location = gpu?.dataCenters?.find(d => d.id === p.region);
  if (!location || !['HIGH','MEDIUM','LOW'].includes(location.availability) || !gpu?.price?.secure ||
    (gpu.maxCount?.secure ?? 0) < p.cards) return;
  return gpu.price.secure;
}

// The two signed URLs grant access only to this job's archive and receipt.
// The model runs as an argv vector. No model input is evaluated by a shell.
const supervisor = `import json,os,sys,subprocess,tempfile,tarfile,time,urllib.request
cfg=json.loads(os.environ.pop('SCOPE_POD_TASK'))
def put(url,body,length):
    req=urllib.request.Request(url,data=body,method='PUT',headers={'Content-Length':str(length)})
    with urllib.request.urlopen(req,timeout=120) as response: response.read()
receipt={'success':False,'start':int(time.time()*1000)}
try:
    os.makedirs('/output',exist_ok=True)
    with tempfile.TemporaryFile() as log:
        try: subprocess.run(cfg['argv'],check=True,timeout=cfg['timeout'],stdout=log,stderr=subprocess.STDOUT)
        finally:
            log.seek(max(0,log.tell()-60000))
            receipt['logs']=log.read().decode(errors='replace')
    with tempfile.TemporaryFile() as archive:
        with tarfile.open(fileobj=archive,mode='w') as tar: tar.add('/output',arcname='.')
        length=archive.tell()
        if length>4*1024**3: raise ValueError('Output exceeds 4 GiB')
        archive.seek(0)
        put(cfg['archive'],archive,length)
    receipt.update(success=True,size=length)
except Exception as e:
    receipt['error']=type(e).__name__ + (' exit '+str(e.returncode) if isinstance(e,subprocess.CalledProcessError) else '')
finally:
    receipt['end']=int(time.time()*1000)
    data=json.dumps(receipt).encode()
    put(cfg['receipt'],data,len(data))
sys.exit(0 if receipt['success'] else 1)`;

export async function launchPod(p: Pool, s: RunSpec, upload: Upload) {
  const rate = await podRate(p);
  if (!rate || (s.maxHourlyMicros && Math.round(rate * 1e6) > s.maxHourlyMicros))
    throw new HttpError(409);
  const id = s.executionId ?? s.id;
  const pod = await request<Pod>('/pods','POST',{
    name:'scope-' + id, image:s.image, gpu:{id:p.instanceType,count:s.cards}, cloud:'SECURE',
    dataCenterIds:[p.region], disk:p.diskGb, ports:[], startSsh:false, startJupyter:false,
    entrypoint:['python3','-c'], cmd:[supervisor], restarts:{policy:'NEVER',terminateOnExit:true},
    stopAt:new Date(Date.now() + (Math.max(900,p.coldStartSeconds*3) + s.timeout + 300)*1000).toISOString(),
    env:{...s.env,SCOPE_POD_TASK:JSON.stringify({argv:s.command ?? p.modelCommand, timeout:s.timeout, ...upload})},
  },id);
  if (!pod.id) throw Error('Missing RunPod pod ID.');
  return pod.id;
}
export async function observePod(name: string, remoteId?: string|null): Promise<Observation> {
  let pod: Pod | undefined;
  if (remoteId) pod = await request<Pod>('/pods/' + encodeURIComponent(remoteId));
  else {
    let cursor: string | null = null;
    do {
      const page: {pods:Pod[];pagination:{nextCursor:string|null}} = await request('/pods?limit=100' +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      pod = page.pods.find(p => p.name === name);
      cursor = page.pagination.nextCursor;
    } while (!pod && cursor);
  }
  if (!pod) return { state:'missing' };
  if (pod.name !== name) throw Error('Unexpected RunPod pod name.');
  const state = pod.status === 'RUNNING' ? 'running' : ['EXITED','ERROR','TERMINATED'].includes(pod.status) ? 'failed' : 'queued';
  return {id:pod.id,state,start:pod.startedAt ? Date.parse(pod.startedAt) : undefined};
}
export async function releasePod(id: string) {
  await request('/pods/' + encodeURIComponent(id),'DELETE');
}

export function runpodExecutor(pool: Pool): Executor {
  return {
    async launch(spec, upload, desktop) {
      if (desktop) throw new HttpError(422);
      return launchPod(pool, spec, upload);
    },
    observe: (spec, remoteId) => observePod(resourceName(spec), remoteId),
    async release(_spec, remoteId) {
      if (remoteId) await releasePod(remoteId);
    },
  };
}
