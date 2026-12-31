import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const filename = 'claude_desktop_config.json';
async function exists(path: string) {
  try { await access(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

export async function desktopProfile(platform = process.platform, home = homedir(), env = process.env) {
  if (env.SCOPE_CLAUDE_CONFIG) {
    if (!isAbsolute(env.SCOPE_CLAUDE_CONFIG)) throw Error('SCOPE_CLAUDE_CONFIG must be an absolute config file path.');
    return env.SCOPE_CLAUDE_CONFIG;
  }
  const roaming = env.APPDATA ?? join(home, 'AppData', 'Roaming');
  const local = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
  const candidates = platform === 'win32' ? [join(roaming, 'Claude'), join(local, 'Claude-3p')]
    : platform === 'darwin' ? [join(home, 'Library', 'Application Support', 'Claude')]
    : [join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'Claude')];
  if (platform === 'win32') {
    // Electron helpers include the active user-data directory even when the main process does not.
    const query = `Get-CimInstance Win32_Process -Filter "name='Claude.exe'" | ForEach-Object { if ($_.CommandLine -match '--user-data-dir=(?:"([^"]+)"|([^ ]+))') { ($Matches[1] + $Matches[2]) } } | Select-Object -Unique`;
    try {
      const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { windowsHide: true, timeout: 5000 });
      const active = stdout.trim().toLowerCase().split(/\r?\n/);
      const matches = candidates.filter(dir => active.includes(dir.toLowerCase()));
      if (matches.length === 1) return join(matches[0]!, filename);
    } catch { /* A closed app has no running profile. Check the on-disk profiles below. */ }
  }
  const profiles: string[] = [];
  for (const dir of candidates) if (await exists(dir)) profiles.push(join(dir, filename));
  if (profiles.length > 1) {
    throw Error('Multiple Claude Desktop profiles found. Open the Claude Desktop app you use and rerun setup, or set SCOPE_CLAUDE_CONFIG to its config file.');
  }
  return profiles[0];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export async function configureDesktop(path: string, entry: string, origin: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + '.scope-setup.lock';
  await writeFile(lock, '', { flag: 'wx', mode: 0o600 }).catch(error => {
    if (error.code === 'EEXIST') throw Error('Another SCOPE setup holds ' + lock + '. Close it before retrying.');
    throw error;
  });
  const tmp = path + '.' + randomUUID();
  try {
    const before = await exists(path) ? await readFile(path, 'utf8') : undefined;
    const config: unknown = before === undefined ? {} : JSON.parse(before.replace(/^\uFEFF/, ''));
    if (!record(config) || (config.mcpServers !== undefined && !record(config.mcpServers))) {
      throw Error('Expected a JSON object with an mcpServers object in ' + path);
    }
    const servers = config.mcpServers ?? {};
    const server = { command: process.execPath, args: [resolve(entry)], env: { SCOPE_API_URL: origin } };
    if (JSON.stringify(servers.scope) === JSON.stringify(server)) return;
    const contents = { ...config, mcpServers: { ...servers, scope: server } };
    await writeFile(tmp, JSON.stringify(contents, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    const current = await exists(path) ? await readFile(path, 'utf8') : undefined;
    if (before !== current) throw Error('Claude changed its config during setup. Rerun the command.');
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
    await rm(lock, { force: true });
  }
}

// An npm exec install can be evicted. Install its exact package in a private per-user
// prefix before writing a command that Claude will launch on a later day.
export async function persistentEntry(entry: string) {
  if (!entry.split(/[\\/]/).includes('_npx')) return entry;
  const npm = process.env.npm_execpath;
  if (!npm || !isAbsolute(npm) || !['npm-cli.js','npx-cli.js'].includes(basename(npm))) {
    throw Error('Use npm exec to install SCOPE MCP, or install its archive globally and run scope-mcp setup.');
  }
  const cli = join(dirname(npm), 'npm-cli.js');
  const scratch = await mkdtemp(join(tmpdir(), 'scope-mcp-install-'));
  const prefix = join(homedir(), '.scope', 'mcp-runtime');
  try {
    const packed = await exec(process.execPath, [cli, 'pack', '--json', '--ignore-scripts', '--pack-destination', scratch], { cwd: dirname(entry) });
    const archive = JSON.parse(packed.stdout)[0].filename as string;
    await mkdir(prefix, { recursive: true, mode: 0o700 });
    await exec(process.execPath, [cli, 'install', '--prefix', prefix, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', join(scratch, basename(archive))], { timeout: 180000 });
    const installed = join(prefix, 'node_modules', '@scope', 'mcp', 'index.js');
    await access(installed);
    return installed;
  } finally { await rm(scratch, { force: true, recursive: true }); }
}

export async function browserSetup(origin: string, open: boolean) {
  const guide = origin + '/setup/mcp';
  try {
    const response = await fetch(origin + '/v1/mcp/setup', { signal: AbortSignal.timeout(6000), redirect: 'error' });
    const config = response.ok ? await response.json() : undefined;
    if (!record(config) || config.endpoint !== origin + '/v1/mcp' || !record(config.clients)) throw Error();
    console.log('Browser connector settings: ' + guide);
    for (const [label, key] of [['Claude', 'claude'], ['ChatGPT', 'chatgpt']] as const) {
      console.log(label + ': ' + (config.clients?.[key] ? 'ready to connect' : 'awaiting operator configuration'));
    }
    console.log('Add the connector in each account and approve SCOPE access. First prompt: List my SCOPE connections.');
    if (open) {
      const program = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', guide] : [guide];
      await exec(program, args, { timeout: 5000, windowsHide: true }).catch(() => {});
    }
  } catch {
    console.log('Browser setup is unavailable at ' + origin + '. Check the hosted release or retry when online.');
  }
}
