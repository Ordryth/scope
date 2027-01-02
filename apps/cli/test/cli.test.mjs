import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Buffer } from 'node:buffer';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import { deploy } from '../dist/deploy.js';
import { monthRange } from '../dist/jobs.js';

const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
test('manifest, credential binding, deploy upsert, paginated resolution and job commands', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scope-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = '123456789012.dkr.ecr.us-east-1.amazonaws.com/scope/models';
  const approvedDigest = 'sha256:' + 'a'.repeat(64);
  const approvals = [];
  let deployment;
  let submission, requestId;
  let desktopRequest;
  const requests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const text = [];
    for await (const buf of req) text.push(buf);
    const body = text.length ? JSON.parse(Buffer.concat(text)) : undefined;
    requests.push(req.method + ' ' + req.url);
    const send = (data, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== 'Bearer fixture-key')
      return send({ error: { message: 'Invalid key' } }, 401);
    if (url.pathname === '/v1/desktop/start' && req.method === 'POST') {
      desktopRequest = body;
      return send({ id: 'desktop-one', status: 'pending', hourlyUsd: 1.1 }, 202);
    }
    if (url.pathname === '/v1/desktop/sessions')
      return send([{ id: 'desktop-one', status: 'running', provider: 'aws', gpuType: 'A10G', estimatedTotalCost: 0.01 }]);
    if (url.pathname === '/v1/desktop/sessions/desktop-one/connect' && req.method === 'POST')
      return send({connectUrl:'https://desktop.example.org/connect#private-fixture'});
    if (url.pathname === '/v1/desktop/sessions/desktop-one/stop' && req.method === 'POST')
      return send({ id: 'desktop-one', status: 'stopping' });
    if (url.pathname === '/v1/cloud-connections')
      return send({ connections: [{ id: 'runner', status: 'verified', name: 'Training' }] });
    if (url.pathname === '/v1/cloud-connections/runner/image-approval') {
      const pinned = url.searchParams.get('image');
      approvals.push(pinned);
      return send({ approved: pinned === repo + '@' + approvedDigest });
    }
    if (url.pathname === '/v1/me')
      return send({ org: { id: 'org_one', name: 'Test org' }, user: null, key: 'CI', ecrRepository: repo });
    if (url.pathname === '/v1/deployments' && req.method === 'GET')
      return send(
        url.searchParams.has('after')
          ? { data: deployment ? [deployment] : [], pageInfo: { hasMore: false } }
          : {
              data: [{ id: 'dep_first', name: 'other', slug: 'other', gpuType: 'auto', status: 'active' }],
              pageInfo: { hasMore: true, endCursor: 'dep_first' },
            },
      );
    if ((req.method === 'POST' && url.pathname === '/v1/deployments') || req.method === 'PATCH') {
      deployment = { ...body, id: 'dep_test', slug: body.name, status: 'active' };
      return send(deployment);
    }
    if (req.method === 'DELETE') return send(null, 204);
    if (url.pathname === '/v1/jobs' && req.method === 'POST') {
      submission = body;
      requestId = req.headers['idempotency-key'];
      return send(
        { id: 'job_test', status: 'completed', output: { demo: 42 }, cost: { totalCostUsd: '0.01' } },
        202,
      );
    }
    if (url.pathname === '/v1/jobs')
      return send({ data: [{ id: 'job_test', status: 'running', createdAt: 'today' }] });
    if (url.pathname === '/v1/jobs/job_quiet/logs')
      return send({ messages: [], attempt: 0, caughtUp: true, terminal: true });
    if (url.pathname.endsWith('/logs')) {
      if (!url.searchParams.has('token'))
        return send({
          messages: ['first', 'first'],
          token: 'tail',
          attempt: 0,
          caughtUp: false,
          terminal: true,
        });
      return send({ messages: [], token: 'tail', attempt: 0, caughtUp: true, terminal: true });
    }
    if (url.pathname === '/v1/jobs/estimate') return send({ recommendation: 'balanced' });
    if (url.pathname === '/v1/usage') return send({ summary: { totalJobs: 1 } });
    if (url.pathname === '/v1/pricing') return send({ pricing: [{ gpuType: 'a10g' }] });
    if (url.pathname.startsWith('/v1/jobs/job_test'))
      return send({ id: 'job_test', status: 'cancelled', cost: { totalCostUsd: '0.01' } });
    send({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const env = { ...process.env, HOME: dir, USERPROFILE: dir };
  delete env.SCOPE_API_URL;
  delete env.SCOPE_API_KEY;
  const cli = (args, stdin = '') =>
    new Promise((ok, fail) => {
      const child = execFile(
        process.execPath,
        [entry, ...args],
        { cwd: dir, env },
        (error, stdout, stderr) => (error ? fail(new Error(stderr)) : ok(stdout)),
      );
      child.stdin.end(stdin);
    });
  await cli(['init']);
  await assert.rejects(cli(['init']), /already exists/);
  await cli(['validate']);
  await cli(['config', 'set', 'apiUrl', origin]);
  await cli(['login'], 'fixture-key\n');
  assert.match(await cli(['whoami']), /Test org/);
  assert.match(await cli(['desktop','start','-c','runner','-g','A10G','--hours','1','--no-open']), /desktop-one/);
  assert.deepEqual(desktopRequest, {connectionId:'runner',gpuType:'A10G',templateId:'base',maxHours:1,autoStopAfterMinutes:60});
  assert.match(await cli(['desktop','status']), /desktop-one.*running/);
  assert.match(await cli(['desktop','connect','--no-open']), /desktop\.example\.org\/connect/);
  assert.match(await cli(['desktop','stop']), /stopping/);
  assert.doesNotMatch(await cli(['config', 'list']), /fixture-key/);
  await assert.rejects(cli(['login'], 'invalid\n'), /Invalid key/);
  assert.match(await cli(['whoami']), /Organization API key/);
  await writeFile(join(dir, 'Dockerfile'), 'FROM scratch\n');
  const cwd = process.cwd();
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  const savedUrl = process.env.SCOPE_API_URL,
    savedKey = process.env.SCOPE_API_KEY;
  try {
    process.chdir(dir);
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    process.env.SCOPE_API_URL = origin;
    process.env.SCOPE_API_KEY = 'fixture-key';
    const invocations = [];
    const execute = async (bin, args, stdin) => {
      invocations.push([bin, ...args]);
      if (args[0] === 'login') assert.equal(stdin.toString(), 'token');
      if (args[1] === 'imagetools') return Buffer.from('Name: ' + args.at(-1) + '\nDigest:    ' + (deployment ? 'sha256:' + 'b'.repeat(64) : approvedDigest) + '\n');
      return Buffer.from(bin === 'aws' ? 'token' : '');
    };
    await assert.rejects(deploy({ gpuCount: 1.5 }, execute), /GPU count/);
    assert.equal(invocations.length, 0);
    await writeFile(join(dir, 'scope.yaml'), (await readFile(join(dir, 'scope.yaml'), 'utf8')) + '\ngpuCount: 2\n');
    await deploy({ gpu: 'a100', gpuCount: 4 }, execute);
    assert.equal(deployment.gpuCount, 4);
    assert.equal(deployment.gpuType, 'a100-40gb');
    const firstImage = deployment.containerImage;
    await deploy({}, execute);
    assert.equal(deployment.gpuCount, 2);
    assert.equal(firstImage, repo + '@' + approvedDigest);
    assert.deepEqual(approvals, [firstImage, repo + '@sha256:' + 'b'.repeat(64)]);
    assert.equal(deployment.containerImage, approvals[1]);
    assert.equal(requests.filter((r) => r === 'PATCH /v1/deployments/dep_test').length, 1);
    assert.deepEqual(
      invocations.slice(0, 4).map((c) => c.slice(0, 2)),
      [
        ['docker', 'buildx'],
        ['aws', 'ecr'],
        ['docker', 'login'],
        ['docker', 'push'],
      ],
    );
    for (const repository of ['docker.io/scope-test/model','ghcr.io/scope-test/model','eastus.azurecr.io/model','us-west1-docker.pkg.dev/test-project/models/test']) {
      invocations.length = 0;
      await deploy({repository}, execute);
      assert.match(deployment.containerImage, /@sha256:[0-9a-f]{64}$/);
      assert.equal(deployment.containerImage.split('@')[0], repository);
      assert(invocations.every(call => call[0] === 'docker'));
    }
    const writes = requests.filter((r) => r.startsWith('PATCH')).length;
    await assert.rejects(deploy({}, async () => Buffer.from('sha256:invalid')), /manifest digest/);
    await assert.rejects(
      deploy({}, async (bin, args) => {
        if (args[0] === 'push') throw new Error('push failed');
        return Buffer.from('token');
      }),
      /push failed/,
    );
    assert.equal(requests.filter((r) => r.startsWith('PATCH')).length, writes);
  } finally {
    process.chdir(cwd);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    if (savedUrl === undefined) delete process.env.SCOPE_API_URL;
    else process.env.SCOPE_API_URL = savedUrl;
    if (savedKey === undefined) delete process.env.SCOPE_API_KEY;
    else process.env.SCOPE_API_KEY = savedKey;
  }
  assert.match(await cli(['deployments', 'list']), /dep_test/);
  await writeFile(join(dir, 'input.json'), '{"prompt":"hello"}');
  await cli(['run', deployment.name, '--file', 'input.json', '--cheapest', '--wait']);
  assert.deepEqual(submission, {
    deploymentId: 'dep_test',
    input: { prompt: 'hello' },
    options: { mode: 'cheapest', allowSpot: true },
  });
  assert.match(requestId, /^[0-9a-f-]{36}$/);
  await cli(['run', deployment.name, '--spot', '--request-id', 'ci-run-1']);
  assert.equal(requestId, 'ci-run-1');
  assert.equal(submission.options.mode, 'spot');
  await cli(['run',deployment.name,'--no-spot']);
  assert.equal(submission.options.allowSpot,false);
  await cli(['run',deployment.name,'--spot-only']);
  assert.equal(submission.options.spotOnly,true);
  await cli(['run',deployment.name,'--batch','--within','24h']);
  assert.equal(submission.options.withinSeconds,86400);
  await assert.rejects(cli(['run',deployment.name,'--within','3h']),/--batch/);
  await assert.rejects(cli(['run', deployment.name, '--input', '[]']), /JSON object/);
  await cli(['estimate', deployment.name]);
  await cli(['jobs', 'list', '--status', 'running']);
  assert.ok(requests.some((r) => r.includes('order=recent') && r.includes('status=running')));
  assert.match(await cli(['jobs', 'get', 'job_test']), /0.01/);
  await cli(['jobs', 'cancel', 'job_test']);
  assert.equal(await cli(['logs', 'job_test', '--follow']), 'first\nfirst\n');
  const quiet = await promisify(execFile)(process.execPath, [entry, 'logs', 'job_quiet'], { cwd: dir, env });
  assert.equal(quiet.stdout, '');
  assert.equal(quiet.stderr, 'No worker logs available for this job.\n');
  await cli(['usage', '--month', '2024-02']);
  assert.ok(requests.includes('GET /v1/usage?start=2024-02-01&end=2024-02-29'));
  await cli(['pricing']);
  await cli(['deployments', 'delete', deployment.name]);
  await cli(['config', 'set', 'apiUrl', 'https://example.org']);
  await assert.rejects(cli(['whoami']), /scope login/);
  await cli(['logout']);
  assert.doesNotMatch(await readFile(join(dir, '.scope', 'config.json'), 'utf8'), /fixture-key/);
  await writeFile(join(dir, 'scope.yaml'), 'name: test\ngpu: unknown\ncontainer: {dockerfile: Dockerfile}\n');
  await assert.rejects(cli(['validate']), /gpu/);
  assert.throws(() => monthRange('2024-13'));
});
