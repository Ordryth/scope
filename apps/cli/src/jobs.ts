import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { client, type Job } from './api.js';

export const terminal = (state: string) => ['completed', 'failed', 'cancelled'].includes(state);
export function clean(text: string) {
  // eslint-disable-next-line no-control-regex -- keep tabs and newlines, remove other terminal controls.
  return stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}
export async function input(options: { input?: string; file?: string }) {
  if (options.input !== undefined && options.file !== undefined)
    throw new Error('Choose either --input or --file.');
  const raw = options.file === undefined ? options.input : await readFile(options.file, 'utf8');
  if (raw === undefined) return {};
  let value;
  try {
    value = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Invalid input JSON. Use --file input.json to avoid shell quoting.');
  }
  if (!value || Array.isArray(value) || typeof value !== 'object')
    throw new Error('Job input must be a JSON object.');
  return value as Record<string, unknown>;
}
export async function run(
  name: string,
  options: { requestId?: string; connection?:string; wait?: boolean; spot?: boolean; spotOnly?:boolean; batch?:boolean; within?:string; maxInterruptions?:number; checkpointInterval?:number; cheapest?: boolean; input?: string; file?: string; provider?: string; maxPrice?: number },
) {
  if(options.spotOnly && options.spot===false) throw new Error('Choose --no-spot or --spot-only.');
  if(options.cheapest && options.spot===true) throw new Error('Choose --cheapest or --spot.');
  let withinSeconds;
  if(options.within){
    const duration=/^(\d+)([smhd])$/.exec(options.within);
    if(!options.batch || !duration) throw new Error('Use --batch --within 24h (units: s, m, h, d).');
    withinSeconds=Number(duration[1])*({s:1,m:60,h:3600,d:86400}[duration[2]!]!);
    if(withinSeconds<1 || withinSeconds>604800) throw new Error('Choose a window between 1 second and 7 days.');
  }
  const payload = await input(options);
  const api = await client();
  const deployment = await api.resolve(name);
  const requestId = options.requestId ?? randomUUID();
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(requestId))
    throw new Error('Use 1 to 128 letters, digits, periods, underscores, colons or hyphens for --request-id.');
  console.error('To retry this submission, repeat the same command with --request-id ' + requestId);
  let job = await api.request<Job>('/jobs', 'POST', {
    deploymentId: deployment.id, connectionId:options.connection,
    input: payload,
    options: {
      mode: options.batch ? 'batch' : options.spotOnly || options.spot ? 'spot' : options.cheapest ? 'cheapest' : 'balanced',
      allowSpot: options.spot!==false, spotOnly:options.spotOnly, withinSeconds, maxInterruptions:options.maxInterruptions,
      checkpointInterval:options.checkpointInterval,allowedProviders: options.provider ? [options.provider] : undefined, maxPricePerHour: options.maxPrice,
    },
  }, requestId);
  console.log(job.id);
  if (!options.wait) return;
  let lastState = '';
  while (!terminal(job.status)) {
    if (job.status !== lastState) console.error(job.status);
    lastState = job.status;
    await sleep(2000);
    job = await api.job(job.id);
  }
  console.log(
    JSON.stringify(
      { status: job.status, execution: job.execution, cost: job.cost, output: job.output, outputUrl: job.outputUrl },
      null,
      2,
    ),
  );
  if(job.cost?.saved) console.log('Job cost $'+job.cost.totalCostUsd+'. Comparable on-demand cost $'+job.cost.onDemandWouldBe+'. Savings '+job.cost.saved+'.');
  if (job.status !== 'completed') throw new Error(job.error || 'Job ' + job.status);
}
export async function logs(id: string, options: { follow?: boolean }) {
  const api = await client();
  let token: string | undefined;
  let attempt = 0;
  let finalPoll = false;
  let waiting = false;
  let printed = false;
  const until = options.follow ? undefined : Date.now() + 1;
  for (;;) {
    const q = new URLSearchParams({ page: '1', attempt: String(attempt) });
    if (token) q.set('token', token);
    if (until) q.set('until', String(until));
    const page = await api.request<{
      messages: string[];
      attempt: number;
      token?: string;
      caughtUp: boolean;
      terminal: boolean;
    }>('/jobs/' + encodeURIComponent(id) + '/logs?' + q);
    if (!Array.isArray(page.messages)) throw new Error('Paged logs require the updated SCOPE API.');
    for (const message of page.messages) {
      console.log(clean(message));
      printed = true;
    }
    token = page.token;
    attempt = page.attempt;
    if (!page.caughtUp) continue;
    if (!options.follow || (page.terminal && finalPoll)) {
      if (!printed) console.error('No CloudWatch output available for this job.');
      return;
    }
    if (!printed && !waiting) {
      console.error('Waiting for worker logs. Press Ctrl+C to stop following.');
      waiting = true;
    }
    finalPoll = page.terminal;
    await sleep(2000);
  }
}
export function monthRange(month?: string) {
  if (month === undefined) return '';
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Use a month in YYYY-MM format.');
  const end = new Date(month + '-01T00:00:00Z');
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return '?start=' + month + '-01&end=' + end.toISOString().slice(0, 10);
}
