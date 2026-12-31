import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { configureDesktop, desktopProfile } from '../dist/setup.js';

test('desktop setup preserves settings, is repeatable, and leaves malformed JSON intact', async t => {
  const home = await mkdtemp(join(tmpdir(), 'scope-profile-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'claude_desktop_config.json');
  const entry = join(home, 'server.js'), origin = 'https://scope.example.com';
  const existing = { preferences: { font: 'large' }, mcpServers: { other: {command:'other'} } };
  await writeFile(path, '\uFEFF' + JSON.stringify(existing));
  await configureDesktop(path, entry, origin);
  const current = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(current.preferences, existing.preferences);
  assert.deepEqual(current.mcpServers.other, existing.mcpServers.other);
  assert.deepEqual(current.mcpServers.scope, {command:process.execPath,args:[entry],env:{SCOPE_API_URL:origin}});
  const changed = (await stat(path)).mtimeMs;
  await configureDesktop(path, entry, origin);
  assert.equal((await stat(path)).mtimeMs, changed);
  await writeFile(path, '{invalid');
  await assert.rejects(configureDesktop(path, entry, origin));
  assert.equal(await readFile(path,'utf8'), '{invalid');
});

test('browser-only machines get no new desktop profile; existing profiles and explicit overrides are detected', async t => {
  const home = await mkdtemp(join(tmpdir(), 'scope-profile-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  assert.equal(await desktopProfile('linux', home, {}), undefined);
  const dir = join(home,'Library','Application Support','Claude');
  await mkdir(dir,{recursive:true});
  assert.equal(await desktopProfile('darwin',home,{}), join(dir,'claude_desktop_config.json'));
  const custom = join(home,'custom.json');
  assert.equal(await desktopProfile('win32',home,{SCOPE_CLAUDE_CONFIG:custom}), custom);
});
