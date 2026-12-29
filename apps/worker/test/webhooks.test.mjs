import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { postResult } from '../dist/webhooks.js';

test('local webhook requires the configured origin and receives an idempotency key', async t => {
  let key;
  const server = createServer((req, res) => {
    key = req.headers['idempotency-key'];
    req.resume();
    res.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  await assert.rejects(postResult(origin, '123', '{}'), /not permitted/);
  await postResult(origin + '/jobs', '123', '{}', origin);
  assert.equal(key, 'job_123');
});
