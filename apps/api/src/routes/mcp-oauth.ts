import { randomBytes, createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';

const scope = 'scope-mcp/tools';
const lifetime = 600;
const nonce = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const opaque = /^[A-Za-z0-9_-]{43}$/;
const form = z.record(z.string(), z.string());
const cookieName = (state: string) => '__Host-scope-mcp-' + state;
const cookie = (state: string, value: string, age: number) =>
  cookieName(state) + '=' + value + '; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + age;
const reject = (reply: FastifyReply, error = 'invalid_request') => reply.code(400).send({ error });
type Client = { id: string; redirects: string[] };
export type BrowserClients = { claude?: Client; chatgpt?: Client };
type Grant = { id: string; redirect: string; state: string };
type Flow = Grant & { browser: string };
type Code = Grant & { code: string };

// Cognito handles browser authentication, PKCE verification, signing and refresh.
// The adapter adds RFC 9207 issuer identification so ChatGPT can use its stable
// callback. All transient grants are shared across the hosted ECS replicas.
export function registerMcpOAuth(app: FastifyInstance, origin: string, domain: string, clients: BrowserClients, redis: Pick<Redis, 'set'|'get'|'getdel'>) {
  const endpoint = origin + '/v1/mcp';
  const root = endpoint + '/oauth';
  const callback = root + '/callback';
  const available = Object.values(clients);
  const upstream = new URL(domain);
  if (upstream.protocol !== 'https:' || upstream.origin !== domain) throw Error('Configure an HTTPS Cognito OAuth domain.');
  const resourceOK = (v?: string) => !v || v === endpoint;
  const returnTo = (grant: Grant, key: string, value: string) => {
    const url = new URL(grant.redirect);
    url.searchParams.set(key, value);
    url.searchParams.set('iss', origin);
    if (grant.state) url.searchParams.set('state', grant.state);
    return url.href;
  };

  app.get('/.well-known/oauth-authorization-server', async () => ({
    issuer: origin, authorization_endpoint: root + '/authorize', token_endpoint: root + '/token',
    authorization_response_iss_parameter_supported: true, token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'], scopes_supported: [scope], response_types_supported: ['code'],
    grant_types_supported: ['authorization_code','refresh_token'],
  }));
  app.get('/v1/mcp/oauth/authorize', async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    const parsed = form.safeParse(req.query);
    if (!parsed.success) return reject(reply);
    const q = parsed.data;
    const client = available.find(c => c.id === q.client_id);
    if (!client || !q.redirect_uri || !client.redirects.includes(q.redirect_uri)) return reject(reply);
    const grant: Grant = { id: client.id, redirect: q.redirect_uri, state: q.state ?? '' };
    if (grant.state.length > 2048 || q.response_type !== 'code' || !resourceOK(q.resource) ||
        q.code_challenge_method !== 'S256' || !opaque.test(q.code_challenge ?? '') ||
        (q.scope && q.scope.split(' ').some(s => ![scope,'offline_access'].includes(s)))) {
      return reply.redirect(returnTo(grant, 'error', 'invalid_request'));
    }
    const state = nonce(), browser = nonce();
    const flow: Flow = { ...grant, browser: digest(browser) };
    await redis.set('scope:mcp:flow:' + state, JSON.stringify(flow), 'EX', lifetime);
    const url = new URL('/oauth2/authorize', domain);
    url.search = new URLSearchParams({ client_id: client.id, response_type: 'code', redirect_uri: callback,
      scope, resource: endpoint, code_challenge: q.code_challenge!, code_challenge_method: 'S256', state }).toString();
    return reply.header('Set-Cookie', cookie(state, browser, lifetime)).redirect(url.href);
  });
  app.get('/v1/mcp/oauth/callback', async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    const parsed = form.safeParse(req.query);
    const q = parsed.data;
    if (!q?.state || !opaque.test(q.state)) return reject(reply);
    const key = 'scope:mcp:flow:' + q.state;
    const name = cookieName(q.state) + '=';
    const browser = req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(name))?.slice(name.length);
    if (!browser || !opaque.test(browser)) return reject(reply);
    const data = await redis.get(key);
    const flow: Flow | null = data && JSON.parse(data);
    if (!flow || flow.browser !== digest(browser) || !(await redis.getdel(key))) return reject(reply);
    reply.header('Set-Cookie', cookie(q.state, '', 0));
    if (!q.code || q.error) return reply.redirect(returnTo(flow, 'error', q.error === 'access_denied' ? 'access_denied' : 'server_error'));
    const code = nonce();
    const grant: Code = { id: flow.id, redirect: flow.redirect, state: flow.state, code: q.code };
    await redis.set('scope:mcp:code:' + digest(code), JSON.stringify(grant), 'EX', 300);
    return reply.redirect(returnTo(flow, 'code', code));
  });
  app.register(async tokenApp => {
    tokenApp.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16384 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))));
    tokenApp.post('/v1/mcp/oauth/token', async (req, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma','no-cache');
      const parsed = form.safeParse(req.body);
      if (!parsed.success) return reject(reply);
      const q = parsed.data;
      const client = available.find(c => c.id === q.client_id);
      if (!client || q.client_secret || req.headers.authorization) return reject(reply, 'invalid_client');
      if (!resourceOK(q.resource)) return reject(reply, 'invalid_target');
      const params = new URLSearchParams({ client_id: client.id });
      if (q.grant_type === 'authorization_code') {
        if (!opaque.test(q.code ?? '') || !/^[A-Za-z0-9_~.-]{43,128}$/.test(q.code_verifier ?? '')) return reject(reply, 'invalid_grant');
        const key = 'scope:mcp:code:' + digest(q.code!);
        const data = await redis.get(key);
        const grant: Code | null = data && JSON.parse(data);
        if (!grant || grant.id !== client.id || grant.redirect !== q.redirect_uri || !(await redis.getdel(key))) return reject(reply, 'invalid_grant');
        params.set('code', grant.code);
        params.set('code_verifier', q.code_verifier!);
        params.set('redirect_uri', callback);
      } else if (q.grant_type === 'refresh_token' && q.refresh_token) {
        params.set('refresh_token', q.refresh_token);
      } else return reject(reply, 'unsupported_grant_type');
      params.set('grant_type', q.grant_type);
      const result = await fetch(new URL('/oauth2/token', domain), { method: 'POST', body: params,
        redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (!result.ok) return result.status >= 500 ? reply.code(502).send({error:'temporarily_unavailable'}) : reject(reply, 'invalid_grant');
      return reply.send(await result.json());
    });
  });
}
