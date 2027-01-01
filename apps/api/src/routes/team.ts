import { createHash, randomBytes } from 'node:crypto';
import { and, asc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { browserSessions, organizations, users, workspaceInvites, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { z } from 'zod';
import { isWorkspaceAdmin, lockWorkspaceAdmin } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { hasTeamWork, teamUsage } from '../services/team-usage.js';
import { browserDigest, sessionUser } from './identity.js';

type User = typeof users.$inferSelect;
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const role = z.enum(['admin', 'member', 'viewer']);
const limit = z.number().int().min(0).max(100_000_000).nullable();
const params = z.object({ id: z.string().uuid() });
const accountId = (u: User) => u.accountId ?? u.id;
const ownsMembership = (u: User) => or(eq(users.id, accountId(u)), eq(users.accountId, accountId(u)));
const memberFields = { id: users.id, email: users.email, name: users.name, role: users.role,
  monthlyLimitCents: users.monthlyLimitCents, removedAt: users.removedAt };

async function mail(email: string, workspace: string, url: string) {
  if (!process.env.RESEND_API_KEY || !process.env.SCOPE_INVITE_FROM) return false;
  try {
    const result = await fetch('https://api.resend.com/emails', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'Authorization': 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.SCOPE_INVITE_FROM, to: [email], subject: 'Invitation to ' + workspace,
        text: `You have been invited to join ${workspace} on SCOPE. Sign in with ${email} and accept the invitation:\n\n${url}\n\nThis link expires in seven days.`,
      }),
    });
    return result.ok;
  } catch {
    return false;
  }
}

async function activate(tx: Tx, request: FastifyRequest, from: User, nextId: string) {
  const token = browserDigest(request);
  if (!token) throw new ApiError('UNAUTHORIZED', 'Sign in to switch workspaces.');
  const [changed] = await tx.update(browserSessions).set({ userId: nextId })
    .where(and(eq(browserSessions.digest, token), eq(browserSessions.userId, from.id),
      gt(browserSessions.expiresAt, sql`now()`))).returning({ digest: browserSessions.digest });
  if (!changed) throw new ApiError('CONFLICT', 'The active workspace changed. Reload and try again.');
}

export function registerTeam(app: FastifyInstance, db: Database) {
  async function signedIn(request: FastifyRequest) {
    const user = await sessionUser(db, request);
    if (!user) throw new ApiError('UNAUTHORIZED', 'Sign in to manage workspaces.');
    return user;
  }
  function manageable(actor: User, member: User) {
    if (member.role === 'owner' || (actor.role === 'admin' && member.role === 'admin'))
      throw new ApiError('FORBIDDEN', 'This membership requires the workspace owner to manage it.');
  }
  app.get('/team/workspaces', async request => {
    const user = await signedIn(request);
    const workspaces = await db.select({ id: organizations.id, name: organizations.name, role: users.role })
      .from(users).innerJoin(organizations, eq(users.orgId, organizations.id))
      .where(and(ownsMembership(user), isNull(users.removedAt), isNull(organizations.archivedAt))).orderBy(asc(organizations.name));
    return { workspaces, currentId: user.orgId };
  });
  app.post('/team/workspaces', { config: { rateLimit: { max: 10 } } }, async (request, reply) => {
    const user = await signedIn(request);
    const { name } = validate(z.object({ name: z.string().trim().min(1).max(100) }), request.body);
    const workspace = await db.transaction(async tx => {
      const [workspace] = await tx.insert(organizations).values({ name, teamWorkspace: true, requiresConnection: true }).returning();
      const [member] = await tx.insert(users).values({
        orgId: workspace!.id, accountId: accountId(user), email: user.email, name: user.name, role: 'owner',
      }).returning();
      await activate(tx, request, user, member!.id);
      return { id: workspace!.id, name };
    });
    return reply.code(201).send({ workspace });
  });
  app.post('/team/switch', async request => {
    const user = await signedIn(request);
    const { id } = validate(params, request.body);
    await db.transaction(async tx => {
      const [member] = await tx.select({ id: users.id }).from(users).innerJoin(organizations, eq(users.orgId, organizations.id))
        .where(and(ownsMembership(user), eq(users.orgId, id), isNull(users.removedAt), isNull(organizations.archivedAt)))
        .for('share', { of: users });
      if (!member) throw new ApiError('NOT_FOUND', 'Workspace not found.');
      await activate(tx, request, user, member.id);
    });
    return { id };
  });
  app.get('/team', async request => {
    const user = await signedIn(request);
    const manage = isWorkspaceAdmin(user.role);
    const [[workspace], members, usage, invites] = await Promise.all([
      db.select({ id: organizations.id, name: organizations.name, teamWorkspace: organizations.teamWorkspace,
        monthlyLimitAction: organizations.monthlyLimitAction })
        .from(organizations).where(eq(organizations.id, user.orgId)),
      db.select(memberFields).from(users).where(and(eq(users.orgId, user.orgId), manage ? undefined : eq(users.id, user.id)))
        .orderBy(asc(users.email)),
      teamUsage(db, user.orgId, manage ? undefined : user.id),
      manage ? db.select({ id: workspaceInvites.id, email: workspaceInvites.email, role: workspaceInvites.role,
        monthlyLimitCents: workspaceInvites.monthlyLimitCents, expiresAt: workspaceInvites.expiresAt }).from(workspaceInvites)
        .where(and(eq(workspaceInvites.orgId, user.orgId), isNull(workspaceInvites.acceptedAt), isNull(workspaceInvites.revokedAt),
          gt(workspaceInvites.expiresAt, new Date()))) : [],
    ]);
    const memberScope = manage ? sql`` : sql`and s.user_id=${user.id}`;
    const nativeSessions = await db.execute(sql`
      select s.id,s.provider,s.status,s.expires_at as "expiresAt",s.error,s.cleanup_pending as "cleanupPending",u.email
      from (
        select id, org_id, user_id, status, expires_at, error, cleanup_pending, 'runpod' as provider from runpod_sessions
        union all
        select id, org_id, user_id, status, expires_at, error, cleanup_pending, 'aws' as provider from aws_notebook_sessions
      ) s join users u on s.user_id=u.id
      where s.org_id=${user.orgId} ${memberScope} and (s.status in ('starting','running','stopping') or s.cleanup_pending)
      order by s.expires_at`);
    const alerts = members.flatMap(member => {
      if (member.removedAt || member.monthlyLimitCents === null) return [];
      const spent = usage.filter(row => row.userId === member.id).reduce((sum, row) => sum + row.spentUsd, 0);
      const fraction = member.monthlyLimitCents > 0 ? spent * 100 / member.monthlyLimitCents : 1;
      const threshold = fraction >= 1 ? 100 : fraction >= 0.8 ? 80 : fraction >= 0.5 ? 50 : null;
      return threshold === null ? [] : [{ email: member.email, threshold, spentUsd: spent }];
    });
    return { workspace, members, usage, invites, role: user.role, canManage: manage,
      nativeSessions, alerts, month: new Date().toISOString().slice(0, 7),
      canArchive: user.role === 'owner' && !!workspace?.teamWorkspace };
  });
  app.patch('/team/monthly-limit-action', async request => {
    const actor = await signedIn(request);
    const { action } = validate(z.object({ action: z.enum(['alert', 'stop']) }).strict(), request.body);
    await db.transaction(async tx => {
      await lockWorkspaceAdmin(tx, actor.orgId, actor.id);
      await tx.update(organizations).set({ monthlyLimitAction: action }).where(eq(organizations.id, actor.orgId));
    });
    return { action };
  });
  app.post('/team/invites', { config: { rateLimit: { max: 15 } } }, async (request, reply) => {
    const actor = await signedIn(request);
    const data = validate(z.object({
      email: z.email().trim().max(255).transform(value => value.toLowerCase()), role,
      monthlyLimitCents: limit.default(null),
    }), request.body);
    const token = randomBytes(32).toString('base64url');
    const { workspace } = await db.transaction(async tx => {
      const { workspace, current } = await lockWorkspaceAdmin(tx, actor.orgId, actor.id);
      if (current.role !== 'owner' && data.role === 'admin') throw new ApiError('FORBIDDEN', 'Only owners can invite admins.');
      const [existing] = await tx.select({ id: users.id }).from(users).where(and(eq(users.orgId, actor.orgId),
        eq(users.email, data.email), isNull(users.removedAt)));
      if (existing) throw new ApiError('CONFLICT', 'This email already belongs to a workspace member.');
      await tx.update(workspaceInvites).set({ revokedAt: new Date() }).where(and(eq(workspaceInvites.orgId, actor.orgId),
        eq(workspaceInvites.email, data.email), isNull(workspaceInvites.acceptedAt), isNull(workspaceInvites.revokedAt)));
      await tx.insert(workspaceInvites).values({
        ...data, orgId: actor.orgId, tokenDigest: digest(token), expiresAt: new Date(Date.now() + 7 * 86_400_000),
      });
      return { workspace };
    });
    const url = new URL('/join', process.env.SCOPE_PUBLIC_ORIGIN);
    url.hash = token;
    const emailed = await mail(data.email, workspace.name, url.href);
    return reply.code(201).send({ inviteUrl: url.href, emailed });
  });
  app.post('/team/accept', { config: { rateLimit: { max: 20 } } }, async request => {
    const actor = await signedIn(request);
    const { token } = validate(z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }), request.body);
    return db.transaction(async tx => {
      const lookup = eq(workspaceInvites.tokenDigest, digest(token));
      const [candidate] = await tx.select({ orgId: workspaceInvites.orgId }).from(workspaceInvites).where(lookup);
      if (!candidate) throw new ApiError('NOT_FOUND', 'Invitation is invalid or expired.');
      const [workspace] = await tx.select().from(organizations).where(and(eq(organizations.id, candidate.orgId),
        isNull(organizations.archivedAt))).for('update');
      const [invite] = await tx.select().from(workspaceInvites).where(and(lookup, isNull(workspaceInvites.acceptedAt),
        isNull(workspaceInvites.revokedAt), gt(workspaceInvites.expiresAt, new Date()))).for('update');
      if (!workspace || !invite) throw new ApiError('NOT_FOUND', 'Invitation is invalid or expired.');
      if (actor.email.toLowerCase() !== invite.email) throw new ApiError('FORBIDDEN', 'Sign in with the email address on the invitation.');
      const [existing] = await tx.select().from(users).where(and(eq(users.orgId, invite.orgId), eq(users.email, invite.email)));
      if (existing && accountId(existing) !== accountId(actor)) throw new ApiError('CONFLICT', 'This email is already assigned in the workspace.');
      let member = existing;
      if (!member) [member] = await tx.insert(users).values({
        orgId: invite.orgId, accountId: accountId(actor), email: invite.email, name: actor.name,
        role: invite.role, monthlyLimitCents: invite.monthlyLimitCents,
      }).returning();
      else if (member.removedAt) await tx.update(users).set({ removedAt: null, role: invite.role,
        monthlyLimitCents: invite.monthlyLimitCents }).where(eq(users.id, member.id));
      await tx.update(workspaceInvites).set({ acceptedAt: new Date() }).where(eq(workspaceInvites.id, invite.id));
      await activate(tx, request, actor, member!.id);
      return { workspace: { id: workspace.id, name: workspace.name } };
    });
  });
  app.delete('/team/invites/:id', async (request, reply) => {
    const actor = await signedIn(request);
    const { id } = validate(params, request.params);
    await db.transaction(async tx => {
      await lockWorkspaceAdmin(tx, actor.orgId, actor.id);
      await tx.update(workspaceInvites).set({ revokedAt: new Date() }).where(and(eq(workspaceInvites.id, id),
        eq(workspaceInvites.orgId, actor.orgId), isNull(workspaceInvites.acceptedAt)));
    });
    return reply.code(204).send();
  });
  async function memberChange(request: FastifyRequest, remove: boolean) {
    const actor = await signedIn(request);
    const { id } = validate(params, request.params);
    const change = remove ? {} : validate(z.object({ role: role.optional(), monthlyLimitCents: limit.optional() }), request.body);
    await db.transaction(async tx => {
      const { current } = await lockWorkspaceAdmin(tx, actor.orgId, actor.id);
      const [member] = await tx.select().from(users).where(and(eq(users.id, id), eq(users.orgId, actor.orgId),
        isNull(users.removedAt))).for('update');
      if (!member) throw new ApiError('NOT_FOUND', 'Member not found.');
      manageable(current, member);
      if (change.role === 'admin' && current.role !== 'owner') throw new ApiError('FORBIDDEN', 'Only owners can promote admins.');
      if ((remove || change.role === 'viewer') && await hasTeamWork(tx, actor.orgId, member.id))
        throw new ApiError('CONFLICT', 'Stop the member’s active GPU work before changing their access.');
      if (remove) {
        // API keys must remain revoked even if membership is restored later.
        await tx.execute(sql`update api_keys set expires_at=now() where user_id=${id}`);
        await tx.delete(browserSessions).where(eq(browserSessions.userId, id));
      }
      await tx.update(users).set(remove ? { removedAt: new Date() } : {
        role: change.role ?? member.role,
        monthlyLimitCents: change.monthlyLimitCents === undefined ? member.monthlyLimitCents : change.monthlyLimitCents,
      }).where(eq(users.id, id));
    });
    return { ok: true };
  }
  app.patch('/team/members/:id', request => memberChange(request, false));
  app.delete('/team/members/:id', request => memberChange(request, true));
  app.delete('/team/workspace', async request => {
    const actor = await signedIn(request);
    return db.transaction(async tx => {
      const { workspace, current } = await lockWorkspaceAdmin(tx, actor.orgId, actor.id);
      if (current.role !== 'owner' || !workspace.teamWorkspace)
        throw new ApiError('FORBIDDEN', 'Only an owner can archive a team workspace.');
      if (await hasTeamWork(tx, workspace.id)) throw new ApiError('CONFLICT', 'Stop active GPU work before archiving this workspace.');
      await tx.update(organizations).set({ archivedAt: new Date() }).where(eq(organizations.id, workspace.id));
      await activate(tx, request, actor, accountId(actor));
      return { ok: true };
    });
  });
}
