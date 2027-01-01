import { expect, test, vi } from 'vitest';
import Fastify from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { registerMcp } from '../dist/routes/mcp.js';
import { authorize } from '../dist/middleware/auth.js';

test('remote MCP challenges, validates resource-bound tokens and scopes tool calls to the user', async () => {
  const origin = 'https://scope.example.org';
  const issuer = 'https://issuer.example.org/pool';
  vi.stubEnv('SCOPE_PUBLIC_ORIGIN',origin);
  vi.stubEnv('SCOPE_OIDC_ISSUER',issuer);
  vi.stubEnv('SCOPE_MCP_CLIENT_ID','chat-client');
  const app = Fastify();
  try {
    const {publicKey, privateKey} = await generateKeyPair('RS256');
    const key = {...await exportJWK(publicKey), kid:'key', alg:'RS256'};
    vi.stubGlobal('fetch', async () => globalThis.Response.json({keys:[key]}));
    const member = { id: 'person', orgId: 'their-org', role: 'owner', accountId: null };
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => [member] }),
          innerJoin: () => ({ where: async () => [member] }),
        }),
      }),
    };
    app.register(async mcp => registerMcp(mcp,db));
    app.get('/v1/cloud-connections',{onRequest:authorize(db,'jobs:read')},async req => ({
      connections:[{id:req.orgId,name:req.userId,provider:'aws',status:'verified'}],
    }));
    const resource = origin + '/v1/mcp';
    const payload = {jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'scope_list_connections',arguments:{}}};
    const call = token => app.inject({method:'POST',url:'/v1/mcp',headers:{
      accept:'application/json, text/event-stream',...(token && {authorization:'Bearer '+token}),
    },payload});
    const token = (audience, permission) => new SignJWT({client_id:'chat-client',token_use:'access',scope:permission})
      .setProtectedHeader({alg:'RS256',kid:'key'}).setIssuer(issuer).setAudience(audience).setSubject('user')
      .setExpirationTime('5m').sign(privateKey);
    const challenge = await call();
    expect(challenge.headers['www-authenticate']).toContain('resource_metadata=');
    expect(Number(challenge.headers['x-ratelimit-limit'])).toBe(120);
    expect((await app.inject('/.well-known/oauth-protected-resource/v1/mcp')).json().resource).toBe(resource);
    expect((await call(await token(origin,'scope-mcp/tools'))).statusCode).toBe(401);
    expect((await call(await token(resource,'openid'))).statusCode).toBe(401);
    const response = await call(await token(resource,'scope-mcp/tools'));
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.json().result.content[0].text)[0]).toMatchObject({id:'their-org',name:'person'});
    expect(Number(response.headers['x-ratelimit-remaining'])).toBe(116);
  } finally {
    await app.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
