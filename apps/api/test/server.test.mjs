import test from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../dist/server.js';

test('probes return validated responses and reject unexpected query parameters', async t => {
  const app = buildServer(async () => {});
  t.after(() => app.close());
  assert.deepEqual((await app.inject('/health')).json(), { status: 'ok' });
  assert.deepEqual((await app.inject('/ready')).json(), { status: 'ready' });
  const invalid = await app.inject('/health?unknown=1');
  assert.equal(invalid.statusCode, 400);
  assert.deepEqual(invalid.json(), { error: 'Invalid request' });
});

test('dependency failure affects readiness and preserves liveness', async t => {
  const app = buildServer(async () => { throw new Error('offline'); });
  t.after(() => app.close());
  assert.equal((await app.inject('/health')).statusCode, 200);
  const response = await app.inject('/ready');
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), { status: 'unavailable' });
});
