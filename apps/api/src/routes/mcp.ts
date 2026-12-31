import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { users, type Database } from '@scope/db';
import { handleMcp } from '@scope/mcp/dist/http.js';
import { mcpPrincipal } from '../middleware/mcp-principal.js';
import { registerRequestLimits } from '../middleware/request-limits.js';
import { registerMcpOAuth, type BrowserClients } from './mcp-oauth.js';
import type { Redis } from 'ioredis';

export async function registerMcp(app: FastifyInstance, db: Database, redis?: Redis) {
  const legacyClient = process.env.SCOPE_MCP_CLIENT_ID;
  const clients: BrowserClients = {};
  const claude = process.env.SCOPE_MCP_CLAUDE_CLIENT_ID, chatgpt = process.env.SCOPE_MCP_CHATGPT_CLIENT_ID;
  if (claude) clients.claude = {id: claude, redirects: ['https://claude.ai/api/mcp/auth_callback']};
  if (chatgpt) clients.chatgpt = {id: chatgpt, redirects: ['https://chatgpt.com/connector_platform_oauth_redirect']};
  const ids = new Set([legacyClient, claude, chatgpt].filter(Boolean));
  if (!ids.size) return;
  await registerRequestLimits(app, redis);
  const issuer = new URL(process.env.SCOPE_OIDC_ISSUER!).href;
  const origin = new URL(process.env.SCOPE_PUBLIC_ORIGIN!).origin;
  if (!issuer.startsWith('https://') || !origin.startsWith('https://')) throw Error('Hosted MCP requires HTTPS');
  const resource = origin + '/v1/mcp';
  const metadata = origin + '/.well-known/oauth-protected-resource/v1/mcp';
  const scope = 'scope-mcp/tools';
  const origins = new Set([origin]);
  if (clients.claude) origins.add('https://claude.ai');
  if (clients.chatgpt || legacyClient) origins.add('https://chatgpt.com');
  const servers: string[] = [];
  if (claude || chatgpt) {
    if (!redis || !process.env.SCOPE_MCP_OAUTH_DOMAIN) throw Error('Browser connectors require Redis and SCOPE_MCP_OAUTH_DOMAIN.');
    servers.push(origin);
    registerMcpOAuth(app, origin, process.env.SCOPE_MCP_OAUTH_DOMAIN, clients, redis);
  }
  if (legacyClient) servers.push(issuer);
  app.get('/v1/mcp/setup', async () => ({ endpoint: resource, clients: {claude: claude || null, chatgpt: chatgpt || null} }));
  const jwks = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'));
  app.get('/.well-known/oauth-protected-resource/v1/mcp', async () => ({
    resource, authorization_servers: servers, scopes_supported: [scope], bearer_methods_supported: ['header'],
  }));
  app.post('/v1/mcp', { config: { rateLimit: { max: 120 } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (req.headers.origin && !origins.has(req.headers.origin))
      return reply.code(403).send({error:'Unrecognized Origin'});
    const challenge = () => reply.code(401).header('WWW-Authenticate',
      'Bearer resource_metadata="' + metadata + '", scope="' + scope + '"').send({error:'Sign in to SCOPE to connect.'});
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token) return challenge();
    let subject;
    try {
      const {payload} = await jwtVerify(token, jwks, {issuer, audience:resource, algorithms:['RS256'], requiredClaims:['exp','sub']});
      if (payload.token_use !== 'access' || typeof payload.client_id !== 'string' || !ids.has(payload.client_id) ||
        typeof payload.scope !== 'string' || !payload.scope.split(' ').includes(scope)) return challenge();
      subject = payload.sub;
    } catch { return challenge(); }
    const [user] = await db.select({id:users.id, orgId:users.orgId}).from(users)
      .where(eq(users.identitySubject, issuer + '#' + subject)).limit(1);
    if (!user) return reply.code(403).send({error:'Open your SCOPE workspace once, then reconnect your assistant.'});
    const headers = new Headers();
    for (const key of ['accept','content-type','mcp-protocol-version']) {
      const value = req.headers[key];
      if (typeof value === 'string') headers.set(key,value);
    }
    const result = await handleMcp(new Request(resource,{method:'POST',headers}), req.body, async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== origin || !url.pathname.startsWith('/v1/')) throw Error('Invalid internal API route');
      const headers = Object.fromEntries(new Headers(init?.headers));
      const response = await mcpPrincipal.run(user, async () => await app.inject({
        url:url.pathname + url.search, method:init?.method === 'POST' ? 'POST' : 'GET',
        headers, payload:typeof init?.body === 'string' ? init.body : undefined,
      }));
      return new Response(response.body,{status:response.statusCode});
    });
    if (result.type) reply.type(result.type);
    return reply.code(result.status).send(result.body);
  });
  for (const method of ['GET','DELETE'] as const) app.route({method,url:'/v1/mcp',
    handler:async (_req,reply) => reply.code(405).header('Allow','POST').send()});
}
