import { expect, test, vi } from 'vitest';
import Fastify from 'fastify';
import { URL, URLSearchParams } from 'node:url';
import { registerMcpOAuth } from '../dist/routes/mcp-oauth.js';

test.each([
  ['claude', 'https://claude.ai/api/mcp/auth_callback'],
  ['chatgpt', 'https://chatgpt.com/connector_platform_oauth_redirect'],
])('browser PKCE flow for %s binds browser, client, redirect and resource', async (id, redirect) => {
  const origin = 'https://scope.example.org', domain = 'https://login.example.org';
  const resource = origin + '/v1/mcp', app = Fastify(), store = new Map();
  const getdel = async key => { const v = store.get(key); store.delete(key); return v; };
  registerMcpOAuth(app, origin, domain, {
    claude:{id:'claude',redirects:['https://claude.ai/api/mcp/auth_callback']},
    chatgpt:{id:'chatgpt',redirects:['https://chatgpt.com/connector_platform_oauth_redirect']},
  }, {set:async (key,v) => store.set(key,v), get:async key => store.get(key), getdel});
  const fetch = vi.fn(async () => globalThis.Response.json({access_token:'upstream-token',token_type:'Bearer'}));
  vi.stubGlobal('fetch',fetch);
  try {
    const discovery = (await app.inject('/.well-known/oauth-authorization-server')).json();
    expect(discovery).toMatchObject({issuer:origin, authorization_response_iss_parameter_supported:true,code_challenge_methods_supported:['S256']});
    const args = {client_id:id,redirect_uri:redirect,resource,response_type:'code',state:'user-state',code_challenge:'b'.repeat(43),code_challenge_method:'S256'};
    const authorize = q => app.inject({url:'/v1/mcp/oauth/authorize?' + new URLSearchParams(q)});
    expect((await authorize({...args,redirect_uri:'https://other.example/callback'})).statusCode).toBe(400);
    const error = new URL((await authorize({...args,resource:origin})).headers.location);
    expect(error.searchParams.get('iss')).toBe(origin);
    expect(error.searchParams.get('error')).toBe('invalid_request');
    const start = await authorize(args);
    const upstream = new URL(start.headers.location);
    expect(upstream.origin).toBe(domain);
    expect(upstream.searchParams.get('code_challenge')).toBe(args.code_challenge);
    expect(upstream.searchParams.get('resource')).toBe(resource);
    const callback = '/v1/mcp/oauth/callback?code=upstream-code&state=' + upstream.searchParams.get('state');
    expect((await app.inject(callback)).statusCode).toBe(400);
    const headers = {cookie:start.headers['set-cookie'].split(';')[0]};
    const complete = new URL((await app.inject({url:callback,headers})).headers.location);
    expect((await app.inject({url:callback,headers})).statusCode).toBe(400);
    expect(complete.origin + complete.pathname).toBe(redirect);
    expect(complete.searchParams.get('iss')).toBe(origin);
    expect(complete.searchParams.get('state')).toBe(args.state);
    const grant = {grant_type:'authorization_code',client_id:id,redirect_uri:redirect,resource,code:complete.searchParams.get('code'),code_verifier:'v'.repeat(43)};
    const exchange = body => app.inject({method:'POST',url:'/v1/mcp/oauth/token',headers:{'content-type':'application/x-www-form-urlencoded'},payload:new URLSearchParams(body).toString()});
    expect((await exchange({...grant,client_id:id==='claude'?'chatgpt':'claude'})).statusCode).toBe(400);
    expect((await exchange({...grant,redirect_uri:origin})).statusCode).toBe(400);
    expect((await exchange({...grant,resource:origin})).statusCode).toBe(400);
    expect((await exchange(grant)).json().access_token).toBe('upstream-token');
    expect(fetch.mock.calls[0][1].body.get('redirect_uri')).toBe(resource+'/oauth/callback');
    expect(fetch.mock.calls[0][1].body.get('code_verifier')).toBe(grant.code_verifier);
    expect((await exchange(grant)).statusCode).toBe(400);
    expect((await exchange({grant_type:'refresh_token',client_id:id,refresh_token:'refresh'})).statusCode).toBe(200);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});
