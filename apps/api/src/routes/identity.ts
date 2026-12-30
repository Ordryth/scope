import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, lt, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import * as oidc from 'openid-client';
import { z } from 'zod';
import { browserSessions, loginFlows, organizations, users, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';

const sessionName = '__Host-scope-session';
const flowName = '__Host-scope-login';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const cookie = (name: string, value: string, age: number) =>
  name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + age;
function readCookie(req: FastifyRequest, name: string) {
  return req.headers.cookie
    ?.split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith(name + '='))
    ?.slice(name.length + 1);
}
export async function sessionUser(db: Database, req: FastifyRequest) {
  const token = readCookie(req, sessionName);
  if (!token || !process.env.SCOPE_OIDC_ISSUER) return;
  if (
    !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
    req.headers.origin !== process.env.SCOPE_PUBLIC_ORIGIN
  )
    throw new ApiError('FORBIDDEN', 'Workspace origin mismatch');
  const [record] = await db
    .select({ user: users })
    .from(browserSessions)
    .innerJoin(users, eq(users.id, browserSessions.userId))
    .where(and(eq(browserSessions.digest, hash(token)), gt(browserSessions.expiresAt, sql`now()`)));
  return record?.user;
}
export function registerIdentity(app: FastifyInstance, db: Database) {
  if (!process.env.SCOPE_OIDC_ISSUER) return;
  const issuer = new URL(process.env.SCOPE_OIDC_ISSUER);
  const origin = new URL(process.env.SCOPE_PUBLIC_ORIGIN ?? '');
  const clientId = z.string().min(1).parse(process.env.SCOPE_OIDC_CLIENT_ID);
  if (
    origin.protocol !== 'https:' ||
    origin.origin !== process.env.SCOPE_PUBLIC_ORIGIN ||
    issuer.protocol !== 'https:'
  )
    throw Error('Hosted sign-in requires HTTPS origins');
  const callback = new URL('/v1/auth/callback', origin);
  let client: Promise<oidc.Configuration> | undefined;
  const config = () =>
    (client ??= oidc.discovery(issuer, clientId, undefined, oidc.None()).catch((err) => {
      client = undefined;
      throw err;
    }));
  app.get('/auth/login', { config: { rateLimit: { max: 30 } } }, async (r, reply) => {
    const returnTo = z.object({ returnTo: z.string().max(2048).default('/') }).parse(r.query).returnTo;
    const dest = new URL(returnTo, origin);
    if (!returnTo.startsWith('/') || dest.origin !== origin.origin || dest.pathname.startsWith('/v1/'))
      throw new ApiError('BAD_REQUEST', 'Invalid sign-in destination');
    const verifier = oidc.randomPKCECodeVerifier(),
      state = oidc.randomState(),
      nonce = oidc.randomNonce();
    const url = oidc.buildAuthorizationUrl(await config(), {
      redirect_uri: callback.href,
      scope: 'openid email',
      response_type: 'code',
      state,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
    });
    await db.delete(loginFlows).where(lt(loginFlows.expiresAt, sql`now()`));
    await db.delete(browserSessions).where(lt(browserSessions.expiresAt, sql`now()`));
    await db
      .insert(loginFlows)
      .values({
        state: hash(state),
        nonce,
        verifier,
        returnTo: dest.href,
        expiresAt: new Date(Date.now() + 600000),
      });
    return reply.header('Set-Cookie', cookie(flowName, state, 600)).redirect(url.href);
  });
  app.get('/auth/callback', { config: { rateLimit: { max: 30 } } }, async (r, reply) => {
    const state = readCookie(r, flowName);
    const url = new URL(callback);
    url.search = new URL(r.url, origin).search;
    if (!state || state !== url.searchParams.get('state'))
      throw new ApiError('UNAUTHORIZED', 'Sign-in expired. Start again.');
    const [flow] = await db
      .delete(loginFlows)
      .where(and(eq(loginFlows.state, hash(state)), gt(loginFlows.expiresAt, sql`now()`)))
      .returning();
    if (!flow) throw new ApiError('UNAUTHORIZED', 'Sign-in expired. Start again.');
    const tokens = await oidc.authorizationCodeGrant(await config(), url, {
      pkceCodeVerifier: flow.verifier,
      expectedState: state,
      expectedNonce: flow.nonce,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (
      !claims ||
      claims.email_verified !== true ||
      !z.string().email().max(255).safeParse(claims.email).success
    )
      throw new ApiError('FORBIDDEN', 'Verify your email with your identity provider before continuing');
    const subject = issuer.href + '#' + claims.sub,
      email = String(claims.email).toLowerCase();
    const token = randomBytes(32).toString('base64url');
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${subject},0))`);
      let [u] = await tx.select().from(users).where(eq(users.identitySubject, subject));
      if (!u) {
        if ((await tx.select({ id: users.id }).from(users).where(eq(users.email, email))).length)
          throw new ApiError(
            'CONFLICT',
            'This email belongs to another identity. Contact your administrator.',
          );
        const [org] = await tx
          .insert(organizations)
          .values({ name: email, requiresConnection: true })
          .returning();
        [u] = await tx
          .insert(users)
          .values({ orgId: org!.id, email, identitySubject: subject, role: 'owner' })
          .returning();
      }
      await tx
        .insert(browserSessions)
        .values({ digest: hash(token), userId: u!.id, expiresAt: new Date(Date.now() + 8 * 3600000) });
    });
    return reply
      .header('Set-Cookie', [cookie(flowName, '', 0), cookie(sessionName, token, 28800)])
      .redirect(flow.returnTo);
  });
  app.post('/auth/logout', async (r, reply) => {
    if (r.headers.origin !== origin.origin) throw new ApiError('FORBIDDEN', 'Workspace origin mismatch');
    const token = readCookie(r, sessionName);
    if (token) await db.delete(browserSessions).where(eq(browserSessions.digest, hash(token)));
    return reply
      .header('Set-Cookie', cookie(sessionName, '', 0))
      .code(204)
      .send();
  });
}
