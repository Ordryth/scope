import test from 'node:test';
import assert from 'node:assert/strict';
import { redisConnection } from '../dist/index.js';

test('Redis URLs preserve TLS, authentication and the database number', () => {
  const connection = redisConnection('rediss://user:p%40ss@localhost:6380/2');
  assert.deepEqual(connection, {
    host: 'localhost', port: 6380, username: 'user', password: 'p@ss', db: 2, tls: {},
  });
  assert.throws(() => redisConnection('http://localhost'));
  assert.throws(() => redisConnection('redis://localhost/not-a-db'));
});
