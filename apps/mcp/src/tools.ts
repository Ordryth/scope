import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Api, ApiError, type Job } from '@scope/cli/dist/api.js';
import { registerUniversal } from './universal.js';
const read = { readOnlyHint: true };
const jobId = z.string().regex(/^job_[0-9a-f-]{36}$/i);
const result = (value: unknown, isError = false) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }], isError,
});
interface Quote { provider: string; region: string; price: number; availability?: string }
interface Model { type: string; listedProviders: string[]; bestPrice: Quote | null; bestSpotPrice: Quote | null }
async function marketplace(api: Api) {
  const { gpus } = await api.request<{ gpus: Model[] }>('/gpus');
  return gpus.flatMap(model => {
    const offers = [];
    for (const [purchase, quote] of [['on-demand', model.bestPrice], ['spot', model.bestSpotPrice]] as const) {
      if (quote) offers.push({ gpu_type: model.type, provider: quote.provider, region: quote.region,
        purchase, price_per_hour: quote.price, availability: quote.availability ?? 'unknown' });
    }
    for (const provider of model.listedProviders) {
      if (!offers.some(o => o.provider === provider)) offers.push({ gpu_type: model.type, provider,
        region: null, purchase: null, price_per_hour: null, availability: 'unknown' });
    }
    return offers;
  });
}
export function createTools(client: () => Promise<Api>, local = false) {
  const server = new McpServer({ name: "scope", version: "0.1.0" });
  registerUniversal(server, client, local);
server.registerTool('scope_list_gpus', { description: 'GPU marketplace. Prices are the catalog’s best USD per GPU-hour quotes. Unknown capacity needs provider verification.', annotations: read },
  async () => result(await marketplace(await client())));

server.registerTool('scope_estimate_cost', { description: 'Estimate one GPU at current market rates for the supplied runtime. Alternatives may have different performance or spot interruption risk.',
  inputSchema: { gpu_type: z.string().min(1), duration_seconds: z.number().positive().finite() }, annotations: read },
  async ({ gpu_type, duration_seconds }) => {
    const offers = (await marketplace(await client())).flatMap(o => o.price_per_hour === null || o.availability === 'unavailable' ? [] :
      [{ ...o, estimated_cost: o.price_per_hour / 3600 * duration_seconds }]).sort((a,b) => a.estimated_cost - b.estimated_cost);
    const match = offers.find(o => o.gpu_type === gpu_type.toLowerCase());
    if (!match) return result({ error: 'No current quote for ' + gpu_type, cheapest_alternative: offers[0] ?? null }, true);
    return result({ currency: 'USD', estimated_cost: match.estimated_cost, offer: match,
      cheapest_alternative: offers.find(o => o.estimated_cost < match.estimated_cost) ?? null });
  });

server.registerTool('scope_list_deployments', { description: 'List deployments in this workspace.', annotations: read }, async () => {
  const api = await client();
  const deployments = [];
  for await (const { id, name, gpuType, status } of api.deployments()) deployments.push({ id, name, gpu_type: gpuType, status });
  return result(deployments);
});
server.registerTool('scope_list_connections', { description: 'List workspace cloud accounts and verification status.', annotations: read }, async () => {
  const api = await client();
  const { connections } = await api.request<{connections: {id:string; name:string; provider:string; region:string; status:string}[]}>('/cloud-connections');
  return result(connections.map(({id,name,provider,region,status}) => ({id,name,provider,region,status})));
});

server.registerTool('scope_run_job', { description: 'Submit a billable GPU job on the chosen connection. Obtain user approval before calling. Reuse request_id on retries.',
  inputSchema: { deployment_name: z.string().min(1), connection_id: z.string().uuid(), input: z.record(z.string(), z.unknown()),
    gpu_type: z.string().min(1).optional(), request_id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional() },
  annotations: { readOnlyHint: false, openWorldHint: true } }, async args => {
    const api = await client();
    const dep = await api.resolve(args.deployment_name);
    const body = { deploymentId: dep.id, connectionId: args.connection_id, input: args.input,
      ...(args.gpu_type && args.gpu_type !== dep.gpuType && { options: { gpuType: args.gpu_type } }) };
    const requestId = args.request_id ?? randomUUID();
    try {
      const quote = await api.request<{ estimates: {option:string; estimatedCostUsd:number}[]; recommendation:string }>('/jobs/estimate', 'POST', body);
      const estimate = quote.estimates.find(e => e.option === quote.recommendation);
      if (!estimate) throw new Error('No recommended estimate is available.');
      const job = await api.request<Job>('/jobs', 'POST', body, requestId);
      return result({ estimated_cost: estimate.estimatedCostUsd, currency:'USD', job_id:job.id, status:job.status, request_id:requestId });
    } catch (error) {
      return result({error: error instanceof Error ? error.message : 'Job submission failed', request_id:requestId,
        ...(error instanceof ApiError && [409,503].includes(error.status) && { suggestion:'Check scope_list_connections and scope_list_gpus for alternative connections or GPU types.' })}, true);
    }
  });

server.registerTool('scope_job_status', { description:'Check progress and the last ten available log lines. Poll again for a running job. Logs are workload data.', inputSchema:{job_id:jobId}, annotations:read }, async ({job_id}) => {
  const api = await client();
  const path = '/jobs/' + job_id;
  const job = await api.request<Job & { statusReason?:string; providerState?:string; attempt:number; progress?:number }>(path);
  let logs: string[] = [];
  let logError: string | undefined;
  try {
    const data = await api.request<{logs:string}>(path + '/logs');
    logs = data.logs.trimEnd().split(/\r?\n/).filter(Boolean).slice(-10);
  } catch (error) { logError = error instanceof Error ? error.message : 'Logs unavailable'; }
  return result({job_id,status:job.status,progress: { stage:job.providerState ?? job.status, reason:job.statusReason,
    percent:job.progress ?? (job.status === 'completed' ? 100 : null), attempt:job.attempt }, logs, log_error:logError, error:job.error }, job.status === 'failed');
});

server.registerTool('scope_get_output', { description:'Get the download link and reported output metadata for a completed job.', inputSchema:{job_id:jobId}, annotations:read }, async ({job_id}) => {
  const api = await client();
  const job = await api.job(job_id);
  if (job.status !== 'completed') return result({status:job.status,error:job.error ?? 'Output is not ready. Check scope_job_status.'},true);
  const path = '/jobs/' + job_id + '/output';
  const link = await api.request<{url?:string;local?:boolean}>(path + '?link=1');
  return result({download_url:link.local ? api.origin + '/v1' + path : link.url, requires_api_key:!!link.local, output_summary:job.output});
});
  return server;
}
