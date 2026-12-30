import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const dashboard = fileURLToPath(new URL('../', import.meta.url));
const cli = fileURLToPath(new URL('../../cli/', import.meta.url));
const { version } = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8'));
const downloads = join(dashboard, 'public', 'downloads');
const stage = mkdtempSync(join(dashboard, '.next-cli-pack-'));
const require = createRequire(import.meta.url);
try {
  // Stage each build separately so concurrent dev servers publish only complete archives.
  execFileSync(process.execPath, [
    require.resolve('typescript/bin/tsc'), '-p', join(cli, 'tsconfig.json'),
    '--outDir', join(stage, 'dist'), '--sourceMap', 'false',
  ], { stdio: 'inherit' });
  for (const file of ['package.json', 'README.md', 'LICENSE', 'NOTICE']) {
    copyFileSync(join(cli, file), join(stage, file));
  }
  execFileSync(process.execPath, [process.env.npm_execpath, 'pack'], { cwd: stage, stdio: 'inherit' });
  const archive = `scope-cli-${version}.tgz`;
  mkdirSync(downloads, { recursive: true });
  renameSync(join(stage, archive), join(downloads, archive));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
