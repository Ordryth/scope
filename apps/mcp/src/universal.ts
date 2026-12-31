import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ApiError, type Api, type Job } from '@scope/cli/dist/api.js';
import { z } from 'zod';
import { connectedOffers, marketOffers, preferences, priceComparison, routedJob, runSchema } from './routing.js';
import { saveOutput, savePairing } from './local-files.js';

const result = (value: unknown) => ({content:[{type:'text' as const,text:JSON.stringify(value,null,2)}]});
const read = {readOnlyHint:true};
const filter = {
  gpu_type:z.string().min(1).optional(),min_vram:z.number().int().nonnegative().optional(),
  max_price:z.number().nonnegative().optional(),gpu_count:z.number().int().min(1).max(256).optional(),
  provider:z.string().min(1).optional(),
};
const job = {job_id:z.string().regex(/^job_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)};
interface Connection {id:string;name:string;provider:string;region:string;status:string}
export function registerUniversal(server:McpServer, client:()=>Promise<Api>, local:boolean) {
  server.registerTool('gpu_list_all',{description:'Compare recent regional marketplace quotes from configured providers, or list verified workspace pools. Rates are USD per GPU-hour. Page using offset.',
    inputSchema:{...filter,source:z.enum(['marketplace','connections']).default('marketplace'),offset:z.number().int().nonnegative().default(0),limit:z.number().int().min(1).max(100).default(30)},annotations:read},
    async a => {
      if (a.source==='marketplace') {
        const matches=await marketOffers(await client(),a);
        return result({source:a.source,offers:matches.slice(a.offset,a.offset+a.limit),total:matches.length});
      }
      const {matches,unavailable_connections} = await connectedOffers(await client(),a);
      return result({offers:matches.slice(a.offset,a.offset+a.limit),total:matches.length,unavailable_connections});
    });
  server.registerTool('gpu_find_cheapest',{description:'Find the lowest quoted rate for the requested number of GPUs on a verified connection. Unknown capacity requires submission-time verification.',
    inputSchema:{...filter,gpu_type:z.string().min(1)},annotations:read},async a => {
      const count = a.gpu_count ?? 1;
      const {matches,unavailable_connections,basis} = await priceComparison(await client(),{...a,gpu_count:count});
      const best = matches.find(o => o.availability !== 'unavailable' && o.price_per_hour !== null);
      return result({basis,offer:best ?? null,total_usd_per_hour:best ? best.price_per_hour! * count : null,unavailable_connections});
    });
  server.registerTool('gpu_estimate_cost',{description:'Compare GPU compute cost in USD on verified connections for the supplied duration.',
    inputSchema:{...filter,gpu_type:z.string().min(1),duration_minutes:z.number().positive().finite()},annotations:read},async a => {
      const count = a.gpu_count ?? 1;
      const {matches,unavailable_connections,basis} = await priceComparison(await client(),{...a,gpu_count:count});
      return result({basis,estimates:matches.filter(o => o.availability !== 'unavailable').map(o => ({...o,
        estimated_cost_usd:o.price_per_hour === null ? null : o.price_per_hour*count*a.duration_minutes/60})),unavailable_connections});
    });
  server.registerTool('gpu_run_job',{description:'Compare execution quotes and run once on the best eligible connection. Ask for approval for paid work. Generate one request_id per user intent and reuse it on retry. Use preview for an estimate.',
    inputSchema:runSchema,annotations:{readOnlyHint:false,openWorldHint:true}},async a => {
      try { return result(await routedJob(await client(),a)); }
      catch(e) {
        if (e instanceof ApiError && e.status===404 && /route .*not found/i.test(e.message))
          throw Error('This SCOPE API needs the universal GPU routing update. Existing deployments can use scope_run_job with a verified connection ID.');
        throw e;
      }
    });
  server.registerTool('gpu_job_status',{description:'Get current job state, runtime, cost and failure detail.',inputSchema:job,annotations:read},
    async ({job_id}) => {
      const j = await (await client()).job(job_id);
      return result({id:j.id,status:j.status,execution:j.execution,cost:j.cost,error:j.error});
    });
  server.registerTool('gpu_job_logs',{description:'Read recent provider log lines where available.',inputSchema:{...job,tail:z.number().int().min(1).max(1000).default(100)},annotations:read},
    async ({job_id,tail}) => {
      const {logs} = await (await client()).request<{logs:string}>('/jobs/'+job_id+'/logs?tail='+tail);
      return result({job_id,lines:logs.trimEnd().split(/\r?\n/).filter(Boolean).slice(-tail)});
    });
  server.registerTool('gpu_job_cancel',{description:'Cancel a workspace job and request release of its execution resources.',inputSchema:job,
    annotations:{readOnlyHint:false,destructiveHint:true}},async ({job_id}) => {
      const j = await (await client()).request<Job>('/jobs/'+job_id+'/cancel','POST');
      return result({id:j.id,status:j.status});
    });
  server.registerTool('gpu_get_output',{description:'Return a job output link. Local clients can download the archive to ~/.gpu-mcp/outputs.',inputSchema:{...job,download:z.boolean().default(false)}},
    async ({job_id,download}) => {
      const api = await client();
      const link = await api.request<{url?:string;local?:boolean}>('/jobs/'+job_id+'/output?link=1');
      if (download && local) return result({path:await saveOutput(api,job_id,link)});
      return result({download_url:link.url ?? api.origin+'/v1/jobs/'+job_id+'/output',requires_login:!!link.local});
    });
  server.registerTool('gpu_list_jobs',{description:'List recent jobs in this workspace across providers.',inputSchema:{
    status:z.enum(['all','running','completed','failed','queued','pending','cancelled','interrupted']).default('all'),
    limit:z.number().int().min(1).max(100).default(10)},annotations:read},async a => {
      const page = await (await client()).request<{data:Job[]}>('/jobs?order=recent&limit='+a.limit+(a.status==='all'?'':'&status='+a.status));
      return result(page.data.map(j => ({id:j.id,status:j.status,created_at:j.createdAt,execution:j.execution,cost:j.cost})));
    });
  server.registerTool('gpu_list_providers',{description:'List cloud connections and their verification status.',annotations:read},async () => {
    const {connections,supportedProviders} = await (await client()).request<{connections:Connection[];supportedProviders:string[]}>('/cloud-connections');
    return result({supported:supportedProviders,connections:connections.map(({id,name,provider,region,status})=>({id,name,provider,region,status}))});
  });
  server.registerTool('gpu_add_provider',{description:'Register a workspace cloud connection or get setup instructions. Enter cloud secrets privately on the runner. AWS accepts its public runner role ARN.',
    inputSchema:{provider:z.enum(['aws','gcp','azure','coreweave','lambda','lambda_labs','runpod']),name:z.string().min(1).max(100).optional(),
      region:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,79}$/).optional(),role_arn:z.string().optional()}},async a => {
      const api = await client();
      const url = api.origin+'/settings/cloud-connections';
      if (!local || !a.name || !a.region || (a.provider==='aws' && !a.role_arn)) return result({setup_url:url,provider:a.provider,guide:api.origin+'/setup/cloud'});
      const provider = a.provider.replace('lambda_labs','lambda');
      const {connections} = await api.request<{connections:Connection[]}>('/cloud-connections');
      const existing = connections.find(c=>c.provider===provider && c.name===a.name && c.region===a.region);
      if (existing) return result({connection_id:existing.id,status:existing.status,settings:url});
      const c = await api.request<Connection & {pairing?:unknown}>('/cloud-connections','POST',{
        provider,name:a.name,region:a.region,configuration:provider==='aws'?{roleArn:a.role_arn}:{},
      });
      return result({connection_id:c.id,status:c.status,pairing_file:c.pairing?await savePairing(z.string().uuid().parse(c.id),c.pairing):undefined,setup_url:url});
    });
  server.registerTool('gpu_set_preferences',{description:'Update workspace routing strategy, time limits and USD budgets. Administrator access required.',
    inputSchema:z.object(preferences).partial().shape},async a => result(await (await client()).request('/gpu-preferences','POST',a)));
  server.registerTool('gpu_spending_summary',{description:'Recorded workspace GPU usage and compute cost in USD for a UTC period; week means the last seven days.',
    inputSchema:{period:z.enum(['today','week','month','all']).default('month')},annotations:read},async ({period}) => {
      const start = new Date();
      if (period==='week') start.setUTCDate(start.getUTCDate()-6);
      if (period==='month') start.setUTCDate(1);
      const date = period==='all'?'1970-01-01':start.toISOString().slice(0,10);
      return result(await (await client()).request('/usage?start='+date));
    });
}
