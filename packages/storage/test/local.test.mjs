import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorage } from '../dist/local.js';

test('local objects support binary overwrites and idempotent deletion', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'scope-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = new LocalStorage(directory);
  const key = '../nested/object';
  await storage.put(key, Uint8Array.of(255));
  await storage.put(key, Uint8Array.of(0, 128));
  assert.deepEqual(Array.from(await storage.get(key)), [0, 128]);
  await storage.delete(key);
  await storage.delete(key);
  await assert.rejects(storage.get(key), { code: 'ENOENT' });
});
