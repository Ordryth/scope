import { execFile } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
const portOnly = args.length === 2 && ['--port', '-p'].includes(args[0]) &&
  /^\d+$/.test(args[1]) && Number(args[1]) > 0 && Number(args[1]) <= 65535;
const url = 'http://127.0.0.1:' + (portOnly ? Number(args[1]) : 5173);
const interactive = (!args.length || portOnly) && !process.env.CI && process.env.BROWSER !== 'none';

async function dashboardIsReady() {
  try {
    const response = await globalThis.fetch(url, { redirect: 'error', signal: globalThis.AbortSignal.timeout(3000) });
    if (!response.ok) return false;
    const html = await response.text();
    return html.includes('id="__NEXT_DATA__"') && html.includes('href="/scope-icon.png');
  } catch {
    return false;
  }
}

function openDashboard() {
  console.log('SCOPE dashboard: ' + url);
  const [program, ...parameters] =
    process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url] :
    process.platform === 'darwin' ? ['open', url] : ['xdg-open', url];
  execFile(program, parameters, { windowsHide: true }, error => {
    if (error) console.warn('Open ' + url + ' in your browser.');
  });
}

async function openWhenReady() {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    await delay(500, undefined, { ref: false });
    if (await dashboardIsReady()) return openDashboard();
  }
  console.warn('When the server is ready, open ' + url);
}

if (interactive && await dashboardIsReady()) {
  openDashboard();
} else {
  if (interactive) void openWhenReady();
  // Run Next in this process so Ctrl+C and exit codes retain their native behavior.
  const require = createRequire(import.meta.url);
  const next = require.resolve('next/dist/bin/next');
  process.argv = [process.execPath, next, 'dev', '-H', '127.0.0.1', '-p', '5173', ...args];
  require(next);
}
