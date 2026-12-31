import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('stdio discovery, pricing, submission, progress and output against the SCOPE HTTP contract', async t => {
  const id = 'job_aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const connection = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  let submission;
  const http = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== 'Bearer test-key') return res.writeHead(401).end('{}');
    const path = req.url.split('?')[0];
    const data = {
      '/v1/gpus': { gpus: ['a10g','t4'].map((type,i) => ({ type, listedProviders:['aws'], bestPrice:{provider:'aws',region:'us-east-1',price:2-i,availability:'available'},bestSpotPrice:null })) },
      '/v1/cloud-connections': {connections:[{id:connection,provider:'aws',status:'verified'}],supportedProviders:['aws','runpod']},
      '/v1/gpu-offers': {offers:[
        {connection_id:connection,provider:'aws',region:'us-east-1',gpu_type:'a100-80gb',gpu_count:1,vram_gb:80,price_per_hour:2,spot:false,availability:'unknown'},
        {connection_id:'second',provider:'runpod',region:'US-KS-2',gpu_type:'a100-40gb',gpu_count:1,vram_gb:40,price_per_hour:1,spot:false,availability:'available'},
      ],unavailable_connections:[]},
      '/v1/pricing':{offers:[{provider:'aws',region:'us-east-1',type:'a100-80gb',cards:1,vram:80,price:2,spotPrice:null,availability:'unknown',stale:false}]},
      '/v1/gpu-jobs/prepare':{id:'dep_example'},'/v1/gpu-preferences':{budget_limit_per_job:3},'/v1/usage':{summary:{totalJobs:1}},
      '/v1/deployments': {data:[{id:'dep_example',name:'hello',gpuType:'auto'}],pageInfo:{hasMore:false}},
      '/v1/jobs/estimate': {recommendation:'balanced',estimates:[{option:'balanced',estimatedCostUsd:0.01}]},
      '/v1/jobs': req.method==='GET'?{data:[{id,status:'queued'}]}:{id,status:'queued'},
      ['/v1/jobs/'+id+'/cancel']:{id,status:'cancelled'},
      ['/v1/jobs/'+id]: {id,status:'completed',output:{format:'tar'}},
      ['/v1/jobs/'+id+'/logs']: {logs:Array.from({length:12},(_,i)=>String(i)).join('\n')},
      ['/v1/jobs/'+id+'/output']: {url:'https://example.org/output'},
    };
    if (path === '/v1/jobs/estimate') {
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      const b=JSON.parse(Buffer.concat(chunks));
      Object.assign(data[path].estimates[0],{gpuType:b.options?.gpuType,isSpot:false,estimatedCostUsd:b.connectionId==='second'?0.005:0.01});
    }
    if (path === '/v1/jobs' && req.method==='POST') {
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      submission={body:JSON.parse(Buffer.concat(chunks)),key:req.headers['idempotency-key']};
    }
    if (!(path in data)) return res.writeHead(404).end('{}');
    res.end(JSON.stringify(data[path]));
  });
  await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
  t.after(()=>http.close());
  const client=new Client({name:'scope-test',version:'1'});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('../dist/index.js',import.meta.url))],
    env:{SCOPE_API_URL:'http://127.0.0.1:'+http.address().port,SCOPE_API_KEY:'test-key'}}));
  t.after(()=>client.close());
  assert.equal((await client.listTools()).tools.length,20);
  async function call(name,args={}) {
    const response=await client.callTool({name,arguments:args});
    assert.ok(!response.isError,response.content[0].text);
    return JSON.parse(response.content[0].text);
  }
  assert.equal((await call('scope_list_connections'))[0].id,connection);
  assert.equal((await call('scope_list_deployments'))[0].name,'hello');
  assert.equal((await call('scope_list_gpus')).length,2);
  const price=await call('scope_estimate_cost',{gpu_type:'a10g',duration_seconds:1800});
  assert.equal(price.estimated_cost,1);
  assert.equal(price.cheapest_alternative.gpu_type,'t4');
  assert.equal((await call('scope_run_job',{deployment_name:'hello',connection_id:connection,input:{x:2},gpu_type:'a10g',request_id:'first'})).job_id,id);
  assert.equal(submission.key,'first');
  assert.deepEqual(submission.body,{deploymentId:'dep_example',connectionId:connection,input:{x:2},options:{gpuType:'a10g'}});
  assert.equal((await call('scope_job_status',{job_id:id})).logs[0],'2');
  assert.equal((await call('scope_get_output',{job_id:id})).download_url,'https://example.org/output');
  assert.equal((await call('gpu_list_all',{gpu_type:'A100'})).total,1);
  assert.equal((await call('gpu_find_cheapest',{gpu_type:'A100'})).offer.provider,'runpod');
  assert.equal((await call('gpu_estimate_cost',{gpu_type:'a100',duration_minutes:30})).estimates[0].estimated_cost_usd,0.5);
  const args={image:'model@sha256:'+'0'.repeat(64),gpu_type:'A100',request_id:'unique-request'};
  assert.equal((await call('gpu_run_job',{...args,preview:true})).provider,'runpod');
  assert.equal(submission.key,'first');
  assert.equal((await call('gpu_run_job',args)).job_id,id);
  assert.equal(submission.body.connectionId,'second');
  assert.equal(submission.body.options.maxCostUsd,3);
  assert.equal(submission.body.options.maxDailyCostUsd,100);
  assert.equal((await call('gpu_job_status',{job_id:id})).status,'completed');
  assert.deepEqual((await call('gpu_job_logs',{job_id:id,tail:2})).lines,['10','11']);
  assert.equal((await call('gpu_job_cancel',{job_id:id})).status,'cancelled');
  assert.equal((await call('gpu_get_output',{job_id:id})).download_url,'https://example.org/output');
  assert.equal((await call('gpu_list_jobs'))[0].id,id);
  assert.equal((await call('gpu_list_providers')).supported.length,2);
  assert.ok((await call('gpu_add_provider',{provider:'runpod'})).setup_url);
  assert.equal((await call('gpu_set_preferences',{budget_limit_per_job:3})).budget_limit_per_job,3);
  assert.equal((await call('gpu_spending_summary')).summary.totalJobs,1);
});
