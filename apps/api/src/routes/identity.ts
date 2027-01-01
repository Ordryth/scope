import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import * as oidc from 'openid-client';
import { z } from 'zod';
import { browserSessions, loginFlows, organizations, passwordCredentials, users, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { validate } from '../middleware/validate.js';

const sessionName = '__Host-scope-session';
const flowName = '__Host-scope-login';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const cookie = (name: string, value: string, age: number) =>
  name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + age;
const passwordMode = () => process.env.SCOPE_PASSWORD_AUTH === 'true' && !process.env.SCOPE_OIDC_ISSUER;
const localPasswordMode = () => passwordMode() && process.env.NODE_ENV !== 'production' &&
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(process.env.SCOPE_PUBLIC_ORIGIN ?? '');
const browserCookieName = () => localPasswordMode() ? 'scope-dev-session' : sessionName;
const browserCookie = (value: string, age: number) => {
  const header = cookie(browserCookieName(), value, age);
  return localPasswordMode() ? header.replace('; Secure', '') : header;
};
function requireOrigin(req: FastifyRequest) {
  if (!process.env.SCOPE_PUBLIC_ORIGIN || req.headers.origin !== process.env.SCOPE_PUBLIC_ORIGIN)
    throw new ApiError('FORBIDDEN', 'Workspace origin mismatch');
}
function readCookie(req: FastifyRequest, name: string) {
  return req.headers.cookie
    ?.split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith(name + '='))
    ?.slice(name.length + 1);
}
export async function sessionUser(db: Database, req: FastifyRequest) {
  if (!process.env.SCOPE_OIDC_ISSUER && !passwordMode()) return;
  const token = readCookie(req, browserCookieName());
  if (!token) return;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) requireOrigin(req);
  const [record] = await db
    .select({ user: users })
    .from(browserSessions)
    .innerJoin(users, eq(users.id, browserSessions.userId))
    .innerJoin(organizations, eq(organizations.id, users.orgId))
    .where(and(eq(browserSessions.digest, hash(token)), gt(browserSessions.expiresAt, sql`now()`),
      isNull(users.removedAt), isNull(organizations.archivedAt)));
  const workspace = req.headers['x-scope-workspace'];
  if (record && workspace && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      workspace !== 'org_' + record.user.orgId)
    throw new ApiError('CONFLICT', 'The active workspace changed. Reload before continuing.');
  return record?.user;
}

export function browserDigest(request: FastifyRequest) {
  const token = readCookie(request, browserCookieName());
  return token ? hash(token) : undefined;
}

function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, result) => error ? reject(error) : resolve(result));
  });
}
const credentials = z.object({
  email: z.string().trim().email().max(255).transform(value => value.toLowerCase()),
  password: z.string().min(12).max(128),
});

function registerPasswordIdentity(app: FastifyInstance, db: Database) {
  const configuredOrigin = process.env.SCOPE_PUBLIC_ORIGIN;
  const origin = new URL(configuredOrigin ?? '');
  if (origin.origin !== configuredOrigin || (origin.protocol !== 'https:' && !localPasswordMode()))
    throw Error('Password sign-in requires an HTTPS origin or a local development origin');

  async function issueSession(userId: string) {
    const token = randomBytes(32).toString('base64url');
    await db.delete(browserSessions).where(lt(browserSessions.expiresAt, sql`now()`));
    await db.insert(browserSessions).values({
      digest: hash(token), userId, expiresAt: new Date(Date.now() + 8 * 3600000),
    });
    return browserCookie(token, 28800);
  }

  app.post('/auth/signup', { config: { rateLimit: { max: 5 } } }, async (r, reply) => {
    requireOrigin(r);
    const { email, password, name } = validate(credentials.extend({
      name: z.string().trim().min(1).max(255).optional(),
    }), r.body);
    const salt = randomBytes(16);
    const verifier = salt.toString('hex') + ':' + (await derive(password, salt)).toString('hex');
    const userId = await db.transaction(async tx => {
      const [org] = await tx.insert(organizations).values({ name: email, requiresConnection: true }).returning();
      const [user] = await tx.insert(users).values({ orgId: org!.id, email, name, role: 'owner' }).returning();
      await tx.insert(passwordCredentials).values({ userId: user!.id, verifier });
      return user!.id;
    });
    return reply.header('Set-Cookie', await issueSession(userId)).code(201).send({ email });
  });
  app.post('/auth/login', { config: { rateLimit: { max: 10 } } }, async (r, reply) => {
    requireOrigin(r);
    const { email, password } = validate(credentials, r.body);
    const [record] = await db.select().from(passwordCredentials)
      .innerJoin(users, eq(passwordCredentials.userId, users.id)).where(eq(users.email, email));
    const [salt, expected] = (record?.password_credentials.verifier ?? '0'.repeat(32) + ':' + '0'.repeat(128)).split(':');
    const actual = await derive(password, Buffer.from(salt!, 'hex'));
    const matches = timingSafeEqual(actual, Buffer.from(expected!, 'hex'));
    if (!record || !matches) throw new ApiError('UNAUTHORIZED', 'Invalid email or password');
    return reply.header('Set-Cookie', await issueSession(record.users.id)).send({ email });
  });
}

export function registerIdentity(app: FastifyInstance, db: Database) {
  if (passwordMode() || process.env.SCOPE_OIDC_ISSUER) {
    app.post('/auth/logout', async (r, reply) => {
      requireOrigin(r);
      const token = readCookie(r, browserCookieName());
      if (token) await db.delete(browserSessions).where(eq(browserSessions.digest, hash(token)));
      return reply.header('Set-Cookie', browserCookie('', 0)).code(204).send();
    });
  }
  if (passwordMode()) return registerPasswordIdentity(app, db);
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
        if ((await tx.select({ id: users.id }).from(users).where(and(eq(users.email, email), isNull(users.accountId)))).length)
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
}
