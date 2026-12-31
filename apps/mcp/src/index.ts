#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Api } from '@scope/cli/dist/api.js';
import { createTools } from './tools.js';
import { apiOrigin, authFor, originFor, readConfig, saveConfig } from '@scope/cli/dist/config.js';
import { initLocalConfig } from './config.js';
import password from '@inquirer/password';
import { browserSetup, configureDesktop, desktopProfile, persistentEntry } from './setup.js';
import { fileURLToPath } from 'node:url';

const hosted = 'https://scope.imagica.co.in';
async function client() {
  const config = await readConfig();
  const origin = apiOrigin(process.env.SCOPE_API_URL ?? (process.env.SCOPE_API_KEY ? hosted : config.apiUrl ?? hosted));
  const key = authFor(config, origin);
  if (!key) throw new Error('Get a workspace API key at ' + hosted + ' and configure SCOPE_API_KEY or use scope login for this origin.');
  return new Api(origin, key);
}

async function login(config: Awaited<ReturnType<typeof readConfig>>, origin: string, applyPreferences: boolean) {
  let key = authFor(config, origin);
  if (!key) {
    console.log('Create a workspace key at ' + origin + '/settings?key=runner');
    if (!process.stdin.isTTY) throw Error('Run setup in an interactive terminal or set SCOPE_API_KEY privately.');
    key = await password({message:'SCOPE workspace API key for ' + origin, mask:'*'});
  }
  const api = new Api(origin,key);
  const me = await api.me();
  const local = await initLocalConfig();
  if (applyPreferences && local.preferences && Object.keys(local.preferences).length)
    await api.request('/gpu-preferences','POST',local.preferences);
  const updated = {...config,apiUrl:origin,auth:{origin,key}};
  if (originFor(config) !== origin) {
    delete updated.ecrRepository;
    delete updated.repositoryOrigin;
  }
  await saveConfig(updated);
  console.log('Connected to ' + me.org.name + '. Manage your cloud accounts at ' + origin + '/settings/cloud-connections');
}

async function main() {
  const [command, ...flags] = process.argv.slice(2);
  if (!command) return createTools(client, true).connect(new StdioServerTransport());
  if (command === '--help' || command === '-h') {
    console.log('scope-mcp setup [--browser-only] [--no-open] [--origin <url>]    Connect Claude and ChatGPT\nscope-mcp init    Sign in and apply local preferences');
    return;
  }
  const originFlag = flags.indexOf('--origin');
  let override: string | undefined;
  if (originFlag >= 0) {
    override = flags.splice(originFlag, 2)[1];
    if (!override) throw Error('Supply an API origin after --origin.');
  }
  if (!['setup', 'init'].includes(command) || flags.some(flag => command !== 'setup' || !['--browser-only', '--no-open'].includes(flag))) {
    throw Error('Unknown command or option. Run scope-mcp --help.');
  }
  const config = await readConfig();
  const origin = apiOrigin(override ?? process.env.SCOPE_API_URL ?? (process.env.SCOPE_API_KEY ? hosted : config.apiUrl ?? hosted));
  if (command === 'init') return login(config, origin, true);
  await browserSetup(origin, !flags.includes('--no-open') && !!process.stdout.isTTY);
  if (flags.includes('--browser-only')) return;
  const profile = await desktopProfile();
  if (!profile) {
    console.log('Claude Desktop was not detected. Browser setup works independently. Open the desktop app once and rerun setup to connect it.');
    return;
  }
  await login(config, origin, false);
  const entry = await persistentEntry(fileURLToPath(import.meta.url));
  await configureDesktop(profile, entry, origin);
  console.log('Claude Desktop configured at ' + profile + '. Quit Claude completely, reopen it, and ask: List my SCOPE connections.');
}

main().catch(error => {
  console.error('SCOPE MCP: ' + (error instanceof Error ? error.message : 'Setup failed.'));
  process.exitCode = 1;
});
