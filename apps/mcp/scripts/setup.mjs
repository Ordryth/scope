import { spawnSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';

const root = fileURLToPath(new URL('../../../', import.meta.url));
function run(args) {
  const child = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (child.error) throw child.error;
  if (child.status !== 0) process.exit(child.status ?? 1);
}
run([process.env.npm_execpath, 'install', '--frozen-lockfile']);
run([process.env.npm_execpath, '-r', '--filter', '@scope/mcp...', 'run', 'build']);
run(['apps/mcp/dist/index.js', 'setup', ...process.argv.slice(2)]);
