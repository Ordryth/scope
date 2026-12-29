import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import test from 'node:test';
import { executeDocker } from '../dist/executors/docker.js';

test('missing image is pulled, input is passed as data, and output volume is removed', async () => {
  let config, removal;
  const archive = Buffer.from([0,128,255]);
  const container = {
    start: async () => {}, wait: async () => ({ StatusCode: 0 }),
    getArchive: async ({path}) => { assert.equal(path,'/output/.'); return Readable.from([archive]); },
    inspect: async () => ({ Config: { Labels: {'scope.execution':'attempt-token'} } }),
    remove: async opts => { removal = opts; },
  };
  const docker = {
    getImage: () => ({inspect: async () => { throw Object.assign(new Error('missing'), {statusCode:404}); }}),
    pull: async image => { assert.equal(image,'example:1'); return Readable.from(['{"status":"downloaded"}\n']); },
    createContainer: async opts => { config = opts; return container; }, getContainer: () => container,
  };
  const result = await executeDocker(docker, {jobId:'id',token:'attempt-token',image:'example:1',
    env:{MODEL:'test'},input:{message:'two lines\nsecond',count:2},attempt:1,timeoutSeconds:10}, async stream => {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks),archive);
    return { size: archive.length, checksum: 'test' };
  });
  assert.equal(result.size,archive.length);
  assert.ok(config.Env.includes('SCOPE_INPUT_message=two lines\nsecond'));
  assert.ok(config.Env.includes('SCOPE_INPUT_count=2'));
  assert.ok(config.Env.includes('MODEL=test'));
  assert.deepEqual(removal,{force:true,v:true});
});
