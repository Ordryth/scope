import { execFile } from 'node:child_process';
import { open, unlink } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Command } from 'commander';
import { client, type Api } from './api.js';
import { clean } from './jobs.js';

type Session = {
  id: string;
  status: string;
  gpuType: string;
  provider: string;
  error: string | null;
  hourlyUsd: number;
  expiresAt: string;
  estimatedTotalCost: number;
};
type Offer = {
  connectionId: string;
  gpuType: string;
  instanceType: string;
  hourlyUsd: number;
  provider: string;
  region: string;
  templates: string[];
};
const ended = (s: Session) => ['stopped', 'failed'].includes(s.status);
const route = (id: string) => '/desktop/sessions/' + encodeURIComponent(id);
async function pick(api: Api, id?: string) {
  if (id) return id;
  const available = (await api.request<Session[]>('/desktop/sessions')).filter((s) => !ended(s));
  if (available.length !== 1) throw Error('Choose a session ID from scope desktop status.');
  return available[0]!.id;
}
async function connect(api: Api, id: string, launchBrowser: boolean) {
  const { connectUrl } = await api.request<{ connectUrl: string }>(route(id) + '/connect', 'POST');
  const url = new URL(connectUrl);
  if (
    url.username ||
    url.password ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  )
    throw Error('Invalid desktop gateway address.');
  if (!launchBrowser) {
    console.log(connectUrl);
    return;
  }
  const cmd =
    process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    await promisify(execFile)(
      cmd,
      process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url.href] : [url.href],
      { windowsHide: true },
    );
  } catch {
    throw Error(
      'Could not open the browser. Run scope desktop connect ' + id + ' --no-open for a fresh private link.',
    );
  }
}
export function registerDesktop(cli: Command) {
  const cmd = cli.command('desktop').description('Start and connect to an interactive GPU desktop');
  cmd.command('templates').action(async () => {
    for (const t of await (
      await client()
    ).request<{ id: string; description: string }[]>('/desktop/templates'))
      console.log(t.id + '\t' + clean(t.description));
  });
  cmd
    .command('offers')
    .description('Show online desktop offers in USD per whole machine-hour')
    .action(async () => {
      const rows = await (await client()).request<Offer[]>('/desktop/offers');
      console.log('CONNECTION\tPROVIDER\tREGION\tGPU\tINSTANCE\tUSD/HOUR\tTEMPLATES');
      for (const o of rows)
        console.log(
          clean(
            [
              o.connectionId,
              o.provider,
              o.region,
              o.gpuType,
              o.instanceType,
              o.hourlyUsd,
              o.templates.join(','),
            ].join('\t'),
          ),
        );
      if (!rows.length) console.log('Pair a desktop gateway on a verified cloud connection.');
    });
  cmd
    .command('pair <connection>')
    .description('Create a private pairing file for a customer gateway')
    .requiredOption('--gateway <origin>', 'HTTPS origin of the gateway')
    .option('--out <file>', 'Private output file', 'desktop-pairing.json')
    .action(async (id, opts) => {
      const api = await client(),
        file = await open(opts.out, 'wx', 0o600);
      let saved = false;
      try {
        const pairing = await api.request<Record<string, unknown>>(
          '/desktop/connections/' + encodeURIComponent(id) + '/pair',
          'POST',
          { origin: opts.gateway },
        );
        await file.writeFile(JSON.stringify({ ...pairing, apiOrigin: api.origin }, null, 2) + '\n');
        saved = true;
      } finally {
        await file.close();
        if (!saved) await unlink(opts.out);
      }
      console.log('Pairing saved to ' + clean(opts.out) + '. Transfer it privately to the gateway.');
    });
  cmd
    .command('start')
    .requiredOption('-c, --connection <id>', 'Verified desktop connection')
    .requiredOption('-g, --gpu <model>', 'GPU from scope desktop offers')
    .option('-t, --template <id>', 'Desktop image', 'base')
    .option('--instance <type>', 'Select a specific machine')
    .option('--idle <minutes>', 'Idle shutdown threshold', Number, 60)
    .option('--hours <hours>', 'Hard session deadline', Number, 4)
    .option('--max-price <usd>', 'Maximum USD per machine-hour', Number)
    .option('--no-open', 'Print session ID and return immediately')
    .action(async (opts) => {
      const api = await client();
      let s = await api.request<Session>('/desktop/start', 'POST', {
        connectionId: opts.connection,
        gpuType: opts.gpu,
        instanceType: opts.instance,
        templateId: opts.template,
        autoStopAfterMinutes: opts.idle,
        maxHours: opts.hours,
        maxHourlyUsd: opts.maxPrice,
      });
      console.log(s.id + ' · $' + s.hourlyUsd + '/hour · stop with scope desktop stop ' + s.id);
      if (!opts.open) return;
      const until = Math.min(Date.parse(s.expiresAt), Date.now() + 30 * 60000);
      while (!ended(s) && !['running', 'stopping'].includes(s.status) && Date.now() < until) {
        await sleep(4000);
        const next = await api.request<Session>(route(s.id));
        if (next.status !== s.status) console.log(next.status);
        s = next;
      }
      if (s.status === 'running') return connect(api, s.id, true);
      throw Error(clean(s.error ?? 'Session is ' + s.status + '. Inspect it with scope desktop status.'));
    });
  cmd.command('status [id]').action(async (id) => {
    const api = await client();
    const rows = id
      ? [await api.request<Session>(route(id))]
      : await api.request<Session[]>('/desktop/sessions');
    console.log('SESSION\tSTATE\tPROVIDER\tGPU\tEST. USD');
    for (const s of rows)
      console.log(clean([s.id, s.status, s.provider, s.gpuType, s.estimatedTotalCost].join('\t')));
  });
  cmd
    .command('connect [id]')
    .option('--no-open', 'Print a private, single-use link')
    .action(async (id, opts) => {
      const api = await client();
      await connect(api, await pick(api, id), opts.open);
    });
  cmd
    .command('stop [id]')
    .description('Terminate the desktop and discard its temporary disk')
    .action(async (id) => {
      const api = await client();
      const s = await api.request<Session>(route(await pick(api, id)) + '/stop', 'POST');
      console.log(s.id + ' · ' + s.status);
    });
}
