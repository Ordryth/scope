import { Buffer } from 'node:buffer';
import console from 'node:console';
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Redis } from 'ioredis';
import { createDatabase, jobs, usageRecords } from '@scope/db';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const tag = 'scope-smoke-' + randomUUID();
const temp = await mkdtemp(join(tmpdir(), 'scope-smoke-'));
const token = 'sk_test_' + randomBytes(24).toString('hex');
const containers = [];
const children = [];
const events = new Map();
const hook = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const result = JSON.parse(Buffer.concat(chunks));
  events.set(result.id, result);
  res.writeHead(204).end();
});
let db, redis;

async function waitFor(check, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(150);
  }
  throw new Error('Timed out waiting for ' + check.toString().slice(0,140));
}
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function service(image, port, extra = []) {
  const { stdout } = await exec('docker', ['run','-d','--rm','-p',`127.0.0.1::${port}`,...extra,image]);
  const id = stdout.trim();
  containers.push(id);
  const address = await exec('docker',['port',id,String(port)]);
  return address.stdout.trim().split(':').at(-1);
}
function child(file, env) {
  const proc = fork(join(root, file), [], { env, cwd: root, stdio: ['ignore','inherit','inherit','ipc'] });
  children.push(proc);
  return proc;
}

try {
  const password = randomBytes(16).toString('hex');
  const pgPort = await service('postgres:15-alpine',5432,['-e','POSTGRES_DB=scope','-e','POSTGRES_PASSWORD='+password]);
  const redisPort = await service('redis:7-alpine',6379);
  await exec('docker',['build','-t',tag,join(root,'apps/worker/smoke')]);
  const dbUrl = `postgres://postgres:${password}@127.0.0.1:${pgPort}/scope`;
  const redisUrl = 'redis://127.0.0.1:' + redisPort;
  db = createDatabase(dbUrl);
  await waitFor(() => db.ping().then(() => true, () => false));
  await migrate(db.db, { migrationsFolder: join(root,'packages/db/src/migrations') });
  const portProbe = createServer();
  const apiPort = await listen(portProbe);
  await new Promise(resolve => portProbe.close(resolve));
  const base = 'http://127.0.0.1:' + apiPort;
  const hookOrigin = 'http://127.0.0.1:' + await listen(hook);
  const env = { ...process.env, DATABASE_URL:dbUrl, REDIS_URL:redisUrl, API_PORT:String(apiPort), API_HOST:'127.0.0.1',
    STORAGE_LOCAL_PATH:temp, SCOPE_API_BASE_URL:base, WORKER_LOCAL_WEBHOOK_ORIGIN:hookOrigin };
  await exec(process.execPath,[join(root,'packages/db/dist/seed.js')],{env:{...env,SCOPE_SEED_API_KEY:token}});
  child('apps/api/dist/index.js',env);
  await waitFor(() => globalThis.fetch(base+'/ready').then(r => r.ok, () => false));
  const worker = child('apps/worker/dist/index.js',env);
  redis = new Redis(redisUrl);
  const heartbeatKey = await waitFor(async () => (await redis.keys('scope:workers:*:heartbeat'))[0]);
  const firstBeat = JSON.parse(await redis.get(heartbeatKey)).lastHeartbeat;
  async function api(path, body) {
    const res = await globalThis.fetch(base+'/v1/'+path,{method:body?'POST':'GET',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'}, body:body && JSON.stringify(body)});
    assert.ok(res.ok, path + ' returned HTTP ' + res.status);
    return res.json();
  }
  const dep = await api('deployments',{name:'Local smoke',containerImage:tag,envVars:{MODEL_NAME:'test-model'}});
  const bad = await api('jobs',{deploymentId:dep.id,input:{behavior:'fail'},webhookUrl:hookOrigin+'/job'});
  const failed = await waitFor(async () => {
    const [record] = await db.db.select().from(jobs).where(eq(jobs.id,bad.id.slice(4)));
    return record.status === 'failed' && record;
  },120000);
  assert.equal(failed.attempt,4);
  assert.match(failed.error,/fixture failure/);
  assert.ok(failed.completedAt - failed.startedAt >= 35000);
  assert.notEqual(JSON.parse(await redis.get(heartbeatKey)).lastHeartbeat,firstBeat);
  await waitFor(() => events.get(bad.id)?.status === 'failed');

  const input = {behavior:'success',message:'hello from SCOPE'};
  const good = await api('jobs',{deploymentId:dep.id,input,webhookUrl:hookOrigin+'/job'});
  await waitFor(async () => (await api('jobs/'+good.id)).status === 'running');
  if (process.platform === 'win32') worker.send('shutdown');
  else worker.kill('SIGTERM');
  await waitFor(() => worker.exitCode !== null || worker.signalCode !== null);
  assert.equal(worker.exitCode,0);
  assert.equal(await redis.exists(heartbeatKey),0);
  const done = await api('jobs/'+good.id);
  assert.equal(done.status,'completed');
  assert.equal(done.providerUsed,'local');
  assert.ok(done.cost.gpuSeconds >= 2);
  assert.equal(Number(done.cost.totalCostUsd), 0);
  assert.equal(events.get(good.id)?.status,'completed');
  const download = await globalThis.fetch(done.outputUrl,{headers:{authorization:'Bearer '+token}});
  assert.equal(download.headers.get('content-type'),'application/x-tar');
  const tar = join(temp,'verification.tar');
  await writeFile(tar,Buffer.from(await download.arrayBuffer()));
  const paths = (await exec('tar',['-tf',tar])).stdout.trim().split(/\r?\n/);
  const resultPath = paths.find(path => path.endsWith('nested/result.json'));
  assert.ok(resultPath);
  assert.deepEqual(JSON.parse((await exec('tar',['-xOf',tar,resultPath])).stdout),input);
  const modelPath = paths.find(path => path.endsWith('model.txt'));
  assert.equal((await exec('tar',['-xOf',tar,modelPath])).stdout,'test-model');
  const usage = await db.db.select().from(usageRecords);
  assert.equal(usage.length,2);
  assert.equal(usage.find(row => row.jobId === good.id.slice(4)).costUsd,done.cost.totalCostUsd);
  console.info('PASS: API submission, Docker execution, authenticated archive, four attempts, billing, webhooks, heartbeat and graceful drain');
} finally {
  for (const proc of children) if (proc.exitCode === null && proc.signalCode === null) proc.kill();
  hook.close();
  redis?.disconnect();
  await db?.close();
  for (const id of containers) await exec('docker',['rm','-f','-v',id]).catch(() => {});
  await exec('docker',['image','rm',tag]).catch(() => {});
  const resolved = await realpath(temp);
  if (dirname(resolved) === await realpath(tmpdir()) && basename(resolved).startsWith('scope-smoke-')) {
    await rm(resolve(resolved),{recursive:true,force:true});
  }
}
