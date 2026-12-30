import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const text = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const contents = (archive, entry) => execFileSync('tar', ['-xOzf', archive, entry], { encoding: 'utf8' }).replaceAll('\r\n', '\n');
const cli = JSON.parse(text('apps/cli/package.json'));
const cliArchive = 'apps/frontend/public/downloads/scope-cli-' + cli.version + '.tgz';
const runner = 'apps/api/dist/provider-runner.tar.gz';
const bundled = text('apps/frontend/public/licenses/scope.txt');

for (const name of ['LICENSE', 'NOTICE']) {
  const canonical = text(name);
  for (const context of ['apps/cli', 'apps/worker/gpu', 'apps/worker/smoke', 'apps/worker/smoke/gpu', 'examples/checkpointed-job']) {
    assert.equal(text(join(context, name)), canonical, context + '/' + name);
  }
  assert.equal(contents(cliArchive, 'package/' + name), canonical, cliArchive + ': ' + name);
  for (const context of ['./', './apps/cli/', './apps/worker/gpu/', './apps/worker/smoke/gpu/']) {
    assert.equal(contents(runner, context + name), canonical, runner + ': ' + context + name);
  }
  assert.ok(bundled.includes(canonical.trim()), 'Dashboard missing ' + name);
}
assert.equal(JSON.parse(contents(cliArchive, 'package/package.json')).license, 'Apache-2.0');
assert.equal(contents(runner, './BRAND-LICENSE.md'), text('BRAND-LICENSE.md'));
assert.ok(bundled.includes(text('BRAND-LICENSE.md').trim()), 'Dashboard missing brand license');

const thirdParty = text('apps/frontend/public/licenses/third-party.txt');
assert.ok(thirdParty.includes(text('apps/frontend/licenses/Feather.txt').trim()), 'Dashboard missing Feather MIT license');
for (const pkg of ['@fontsource-variable/geist', '@fontsource/ibm-plex-mono', 'lucide-react']) {
  assert.ok(thirdParty.includes(text(join('apps/frontend/node_modules', pkg, 'LICENSE')).trim()), 'Dashboard missing upstream license for ' + pkg);
}
