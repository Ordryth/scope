#!/usr/bin/env node
import { Command, Option } from 'commander';
import password from '@inquirer/password';
import { createInterface } from 'node:readline/promises';
import { createRequire } from 'node:module';
import { client, Api, type Identity, type Job } from './api.js';
import { apiOrigin, originFor, readConfig, repositoryFor, repositoryPattern, saveConfig } from './config.js';
import { initProject, project } from './project.js';
import { deploy } from './deploy.js';
import { registerDesktop } from './desktop.js';
import { clean, input, logs, monthRange, run } from './jobs.js';

const cli = new Command('scope')
  .description('Deploy containers and run GPU jobs with SCOPE')
  .version(createRequire(import.meta.url)('../package.json').version)
  .showHelpAfterError()
  .showSuggestionAfterError();
function identity(me: Identity) {
  console.log(clean(me.org.name) + ' (' + me.org.id + ')');
  console.log(
    me.user ? clean(me.user.email + ' (' + me.user.role + ')') : 'Organization API key: ' + clean(me.key),
  );
}
async function promptKey() {
  if (process.stdin.isTTY) return password({ message: 'SCOPE API key', mask: '*' });
  const lines = createInterface({ input: process.stdin });
  try {
    for await (const line of lines) return line.trim();
  } finally {
    lines.close();
  }
  throw new Error('Provide an API key on stdin or run scope login in a terminal.');
}
cli
  .command('login')
  .description('Verify and save an API key for this API')
  .action(async () => {
    const config = await readConfig();
    const origin = originFor(config);
    const key = (await promptKey()).trim();
    if (!key) throw new Error('API key is required.');
    const me = await new Api(origin, key).me();
    await saveConfig({ ...config, auth: { origin, key } });
    identity(me);
  });
cli
  .command('logout')
  .description('Remove the saved API key')
  .action(async () => {
    const config = await readConfig();
    delete config.auth;
    await saveConfig(config);
    console.log(
      'Saved credentials cleared.' +
        (process.env.SCOPE_API_KEY ? ' SCOPE_API_KEY is still set in this shell.' : ''),
    );
  });
cli
  .command('whoami')
  .description('Show the authenticated organization and principal')
  .action(async () => identity(await (await client()).me()));
cli
  .command('init')
  .description('Create a scope.yaml in this directory')
  .action(async () => {
    await initProject();
    console.log('Created scope.yaml');
  });
cli
  .command('validate')
  .description('Validate the project manifest')
  .action(async () => {
    const p = await project();
    console.log('Valid scope.yaml for ' + clean(p.name));
  });
cli
  .command('deploy')
  .description('Build and push the project image, then create or update the deployment')
  .option('--gpu <type>', 'Override the GPU in scope.yaml')
  .option('--gpu-count <count>', 'Number of GPUs on one machine (1–256)', Number)
  .option('--repository <image-path>', 'Target ECR, Artifact Registry, ACR, Docker Hub or GHCR image path')
  .option('--connection <id>', 'Check image approval on this workspace connection')
  .action((options) => deploy(options));

function amount(value: string) {
  if (!value.trim() || !Number.isFinite(Number(value)) || Number(value) < 0) throw new Error('Enter a nonnegative number.');
  return Number(value);
}
const providers = ['aws','gcp','azure','coreweave','lambda'];
cli.command('gpus [type]').description('Browse regional GPU prices in USD per GPU-hour')
  .addOption(new Option('--provider <provider>').choices(providers))
  .option('--max-price <usd>', 'Maximum USD per GPU-hour', amount)
  .option('--vram <gb>', 'Minimum GPU memory', amount)
  .action(async (type, opts) => {
    const q = new URLSearchParams();
    for (const key of ['provider','maxPrice','vram']) if (opts[key] !== undefined) q.set(key,String(opts[key]));
    const api = await client(false);
    if (type) {
      const result = await api.request<{providers:{provider:string;region:string;instanceType:string;price:number|null;spotPrice:number|null;availability:string;stale:boolean}[]}>(
        '/gpus/' + encodeURIComponent(type) + '?' + q);
      console.log('PROVIDER\tREGION\tINSTANCE\tUSD/GPU-HR\tSPOT\tINVENTORY');
      for (const p of result.providers) console.log([p.provider,p.region,p.instanceType,p.price ?? '-',p.spotPrice ?? '-',p.stale ? 'stale' : p.availability].join('\t'));
      if (!result.providers.length) console.log('No matching offers.');
    } else {
      type Rate = {provider:string;price:number}|null;
      const result = await api.request<{gpus:{type:string;vram:number;providerCount:number;bestPrice:Rate;bestSpotPrice:Rate}[]}>('/gpus?' + q);
      console.log('GPU\tVRAM (GB)\tPROVIDERS\tON-DEMAND USD/GPU-HR\tPROVIDER\tSPOT USD/GPU-HR\tPROVIDER');
      for (const g of result.gpus) console.log([g.type,g.vram,g.providerCount,g.bestPrice?.price ?? '-',g.bestPrice?.provider ?? '-',g.bestSpotPrice?.price ?? '-',g.bestSpotPrice?.provider ?? '-'].join('\t'));
    }
  });
const deployments = cli.command('deployments').description('Manage deployments');
deployments
  .command('list')
  .description('List deployments in the current organization')
  .action(async () => {
    const api = await client();
    let count = 0;
    for await (const d of api.deployments()) {
      if (!count++) console.log('NAME\tGPU\tSTATUS\tID');
      console.log([clean(d.name), d.gpuType, d.status, d.id].join('\t'));
    }
    if (!count) console.log('No deployments. Run scope deploy from a project.');
  });
deployments
  .command('delete <name>')
  .description('Delete a deployment by name or ID')
  .action(async (name) => {
    const api = await client();
    const d = await api.resolve(name);
    await api.request('/deployments/' + encodeURIComponent(d.id), 'DELETE');
    console.log('Deleted ' + clean(d.name));
  });
cli
  .command('run [deployment]')
  .description('Submit a job')
  .option('--connection <id>', 'Run on a verified workspace connection')
  .addOption(new Option('--input <json>', 'Input JSON object').conflicts('file'))
  .option('--file <path>', 'Read input from a JSON file')
  .option('--cheapest', 'Request cheapest execution')
  .option('--spot','Prefer spot with on-demand fallback')
  .option('--no-spot','Use on-demand capacity only')
  .option('--spot-only','Wait for spot capacity and disable on-demand fallback')
  .option('--batch','Defer work for a favorable spot price')
  .option('--within <duration>','Batch completion target, e.g. 24h or 90m')
  .option('--max-interruptions <count>','Maximum spot interruptions',amount)
  .option('--checkpoint-interval <seconds>','Interval between checkpoint uploads',amount)
  .addOption(new Option('--provider <provider>', 'Restrict execution to one cloud').choices(providers))
  .option('--request-id <id>', 'Reuse a submission ID to retry a run without launching another job')
  .option('--max-price <usd>', 'Maximum cloud USD/hour for all requested GPUs', amount)
  .option('--wait', 'Wait and display result and cost')
  .action(async (name, options) => {
    if (name !== undefined) return run(name, options);
    const current = await project();
    return run(current.name, { ...options, connection: options.connection ?? current.connection });
  });
cli.command('connections').description('List workspace provider connections').action(async () => {
  const api=await client();
  const result=await api.request<{connections:{id:string;provider:string;name:string;region:string;status:string}[]}>('/cloud-connections');
  console.log('ID\tPROVIDER\tNAME\tREGION\tSTATUS');
  for(const c of result.connections)console.log([c.id,c.provider,clean(c.name),clean(c.region),c.status].join('\t'));
});
const jobs = cli.command('jobs').description('Inspect and cancel jobs');
jobs
  .command('list')
  .description('Show the most recent jobs')
  .addOption(
    new Option('--status <status>').choices([
      'pending',
      'queued',
      'running',
      'interrupted',
      'completed',
      'failed',
      'cancelled',
    ]),
  )
  .action(async (options) => {
    const api = await client();
    const q = new URLSearchParams({ order: 'recent', limit: '20' });
    if (options.status) q.set('status', options.status);
    const page = await api.request<{ data: Job[] }>('/jobs?' + q);
    if (!page.data.length) {
      console.log('No matching jobs.');
      return;
    }
    console.log('JOB\tSTATUS\tGPU\tCOST (USD)\tSUBMITTED');
    for (const j of page.data)
      console.log(
        [j.id, j.status, j.gpuTypeUsed ?? '-', j.cost?.totalCostUsd ?? '-', j.createdAt].join('\t'),
      );
  });
jobs
  .command('get <job_id>')
  .description('Show job details and the cost breakdown')
  .action(async (id) => {
    console.log(JSON.stringify(await (await client()).job(id), null, 2));
  });
jobs
  .command('cancel <job_id>')
  .description('Request cancellation')
  .action(async (id) => {
    const job = await (await client()).request<Job>('/jobs/' + encodeURIComponent(id) + '/cancel', 'POST');
    console.log('Cancellation requested for ' + job.id + ' (' + job.status + ')');
  });
cli
  .command('logs <job_id>')
  .description('Print CloudWatch log events')
  .option('--follow', 'Follow until the job finishes')
  .action(logs);
cli
  .command('estimate [deployment]')
  .description('Estimate job runtime and cost')
  .option('--connection <id>', 'Quote using a verified workspace connection')
  .option('--input <json>')
  .option('--file <path>')
  .action(async (name, options) => {
    const payload = await input(options);
      const current = name === undefined ? await project() : undefined;
    const api = await client();
      const d = await api.resolve(name ?? current!.name);
    console.log(
      JSON.stringify(
          await api.request('/jobs/estimate', 'POST', { deploymentId: d.id, input: payload, connectionId: options.connection ?? current?.connection }),
        null,
        2,
      ),
    );
  });
cli
  .command('usage')
  .description('Show metered usage in UTC')
  .option('--spot','Show observed spot reliability and savings for the past 30 days')
  .option('--month <YYYY-MM>')
  .action(async (options) => {
    if(options.spot){console.log(JSON.stringify(await (await client()).request('/usage/spot'),null,2));return;}
    const range = monthRange(options.month);
    console.log(JSON.stringify(await (await client()).request('/usage' + range), null, 2));
  });
cli
  .command('pricing')
  .description('Show current GPU rates')
  .action(async () => {
    const response = await (
      await client(false)
    ).request<{
      offers?: {provider:string;region:string;type:string;instanceType:string;price:number|null;spotPrice:number|null;stale:boolean}[];
      pricing: { gpuType: string; vramGb: number; cloudRatePerHour: string; cloudRatePerSecond: string }[];
    }>('/pricing');
    if (response.offers?.length) {
      console.log('PROVIDER\tREGION\tGPU\tINSTANCE\tUSD/GPU-HOUR\tSPOT\tRATE');
      for (const o of response.offers) console.log([o.provider,o.region,o.type,o.instanceType,o.price ?? '-',o.spotPrice ?? '-',o.stale ? 'stale' : 'current'].join('\t'));
      return;
    }
    console.log('GPU\tVRAM (GB)\tCLOUD USD/HOUR\tCLOUD USD/SECOND');
    for (const p of response.pricing)
      console.log([p.gpuType, p.vramGb, p.cloudRatePerHour, p.cloudRatePerSecond].join('\t'));
  });

const config = cli.command('config').description('Configure apiUrl and ecrRepository');
async function settings() {
  const conf = await readConfig();
  const apiUrl = originFor(conf);
  return { apiUrl, ecrRepository: repositoryFor(conf, apiUrl) ?? '(from API)' };
}
config
  .command('list')
  .description('List effective settings')
  .action(async () => console.log(JSON.stringify(await settings(), null, 2)));
config
  .command('get <key>')
  .description('Read one setting')
  .action(async (key: string) => {
    const values = await settings();
    if (key !== 'apiUrl' && key !== 'ecrRepository') throw new Error('Choose apiUrl or ecrRepository.');
    console.log(values[key]);
  });
config
  .command('set <key> <value>')
  .description('Save a setting')
  .action(async (key, value) => {
    const conf = await readConfig();
    if (key === 'apiUrl') {
      conf.apiUrl = apiOrigin(value);
      if (conf.auth?.origin !== conf.apiUrl) delete conf.auth;
    } else if (key === 'ecrRepository') {
      if (!repositoryPattern.test(value))
        throw new Error('Use a private ECR repository URL without a scheme or image tag.');
      conf.ecrRepository = value;
      conf.repositoryOrigin = originFor(conf);
    } else throw new Error('Choose apiUrl or ecrRepository. Use scope login for credentials.');
    await saveConfig(conf);
    console.log('Saved ' + key);
  });
registerDesktop(cli);
if (process.argv.length === 2) cli.help();
cli.parseAsync().catch((error) => {
  if (error?.name === 'ExitPromptError') {
    process.exitCode = 130;
    return;
  }
  console.error('scope: ' + clean(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
