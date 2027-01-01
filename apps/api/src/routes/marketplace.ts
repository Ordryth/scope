import { eq, lt } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { marketplaceQuotes, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { compareQuotes, marketplaceProvider, marketplaceSources, quoteSchema } from '../services/marketplace.js';
import { sessionUser } from './identity.js';
import { accessMode, sshPublicKey } from '../services/remote-access.js';
import { requireGpuAccess } from '../middleware/auth.js';
import { nativeIntent, runtimeMinutes } from '../services/native-session-safety.js';

type Start = (request: FastifyRequest, reply: FastifyReply, input: unknown, cards?: number) => Promise<unknown>;
const freshMs = 5 * 60_000;
const staleMs = 24 * 60 * 60_000;
const storedQuotes = z.array(quoteSchema);
const filters = z.object({
  provider: marketplaceProvider.optional(),
  gpu: z.string().min(1).max(180).optional(),
  minVram: z.coerce.number().finite().nonnegative().max(4096).optional(),
  available: z.enum(['true', 'false']).optional(),
  refresh: z.enum(['true', 'false']).optional(),
  sort: z.enum(['price', 'vram', 'availability']).default('price'),
}).strict();

export function registerMarketplace(app: FastifyInstance, db: Database,
  start: Record<'runpod' | 'aws' | 'desktop' | 'workstation', Start>, sources = marketplaceSources,
  replay?: (userId: string, intent: ReturnType<typeof nativeIntent>) => Promise<unknown>) {
  async function owner(request: FastifyRequest) {
    const user = await sessionUser(db, request);
    if (!user) throw new ApiError('UNAUTHORIZED', 'Sign in to compare prices from your connected accounts.');
    return user;
  }

  const readCache = (userId: string) => db.select().from(marketplaceQuotes).where(eq(marketplaceQuotes.userId, userId));

  app.get('/marketplace/connections', async request => {
    const connections = await sources(db, await owner(request));
    return { providers: [...new Set(connections.map(connection => connection.provider))],
      directProviders: [...new Set(connections.filter(connection => /^(provider|notebook):/.test(connection.id))
        .map(connection => connection.provider))] };
  });

  app.get('/marketplace', { config: { rateLimit: { max: 90 } } }, async request => {
    const user = await owner(request);
    const query = validate(filters, request.query);
    const [connections, stored] = await Promise.all([sources(db, user), readCache(user.id)]);
    const bySource = new Map(stored.map(row => [row.source, row]));
    const catalogs = await Promise.all(connections.map(async connection => {
      const cached = bySource.get(connection.id);
      const previous = cached?.version === connection.version ? storedQuotes.safeParse(cached.quotes).data : undefined;
      const age = cached ? Date.now() - cached.updatedAt.getTime() : Infinity;
      let quotes = previous ?? [];
      let updatedAt = previous && cached ? cached.updatedAt.toISOString() : null;
      let issue: string | null = null;
      if (!previous || age >= freshMs || query.refresh === 'true') {
        const received = new Date();
        try {
          quotes = await connection.load();
          updatedAt = received.toISOString();
          await db.insert(marketplaceQuotes).values({
            userId: user.id, source: connection.id, version: connection.version, quotes, updatedAt: received,
          }).onConflictDoUpdate({
            target: [marketplaceQuotes.userId, marketplaceQuotes.source],
            set: { version: connection.version, quotes, updatedAt: received },
            setWhere: lt(marketplaceQuotes.updatedAt, received),
          });
        } catch {
          issue = 'Price refresh failed for this connection.';
          if (age >= staleMs) {
            quotes = [];
            updatedAt = null;
          }
        }
      }
      return {
        connection: { id: connection.id, name: connection.name, provider: connection.provider, issue, updatedAt },
        quotes: updatedAt ? quotes.map(quote => ({
          ...quote, updatedAt, stale: !!issue, connectionName: connection.name,
        })) : [],
      };
    }));
    const comparison = compareQuotes(catalogs.flatMap(catalog => catalog.quotes), {
      provider: query.provider, gpu: query.gpu, minVram: query.minVram,
      available: query.available === 'true', sort: query.sort,
    });
    const updatedAt = catalogs.flatMap(catalog => catalog.connection.updatedAt ?? []).sort().at(-1) ?? null;
    return {
      ...comparison,
      connectedProviders: [...new Set(connections.map(c => c.provider))],
      connections: catalogs.map(catalog => catalog.connection),
      updatedAt,
    };
  });

  async function launch(request: FastifyRequest, reply: FastifyReply, requireAccess: boolean) {
    const user = await owner(request);
    requireGpuAccess(user.role);
    const body = validate(z.object({
      offerId: z.string().regex(/^[a-f0-9]{64}$/),
      maxHourlyUsd: z.number().positive().max(999999),
      accessMode: accessMode.optional(),
      publicKey: sshPublicKey.optional(),
      maxMinutes: runtimeMinutes.optional(),
    }).strict(), request.body);
    const { offerId, maxHourlyUsd, accessMode: preferredAccess, publicKey, maxMinutes } = body;
    if (requireAccess && !preferredAccess) throw new ApiError('BAD_REQUEST', 'Choose an access method.');
    request.nativeLaunchIntent = ['marketplace', body];
    const previous = await replay?.(user.id, nativeIntent(request, user.id, body));
    if (previous) return reply.code(202).send(previous);
    const [connections, rows] = await Promise.all([sources(db, user), readCache(user.id)]);
    const match = rows.flatMap(row => {
      const connection = connections.find(c => c.id === row.source && c.version === row.version);
      const quote = storedQuotes.safeParse(row.quotes).data?.find(quote => quote.id === offerId);
      return connection && quote ? [{ row, quote, connection }] : [];
    })[0];
    if (!match) throw new ApiError('NOT_FOUND', 'This marketplace offer could not be found. Refresh prices.');
    const { quote, row, connection } = match;
    if (!quote.launch || Date.now() - row.updatedAt.getTime() >= freshMs || quote.hourlyUsd > maxHourlyUsd)
      throw new ApiError('CONFLICT', 'This offer changed or cannot launch a session. Refresh prices.');
    if (preferredAccess && !quote.accessModes?.includes(preferredAccess))
      throw new ApiError('CONFLICT', 'This connection does not support the selected access method.');
    const cap = Math.min(maxHourlyUsd, quote.hourlyUsd);
    if (quote.launch === 'workstation') {
      if (!publicKey) throw new ApiError('BAD_REQUEST', 'An SSH public key is required for this workstation.');
      request.orgId = user.orgId;
      request.userId = user.id;
      return start.workstation(request, reply, {
        connectionId: connection.connectionId, gpuType: quote.gpu, instanceType: quote.instanceType,
        cards: quote.cards, maxHourlyUsd: cap, publicKey,
      });
    }
    if (quote.launch === 'desktop') {
      request.orgId = user.orgId;
      request.userId = user.id;
      return start.desktop(request, reply, {
        connectionId: connection.connectionId, gpuType: quote.gpu, instanceType: quote.instanceType,
        templateId: quote.template, maxHours: 1, autoStopAfterMinutes: 60, maxHourlyUsd: cap,
      }, quote.cards);
    }
    return start[quote.launch](request, reply, {
      connectionId: connection.connectionId, gpuId: quote.instanceType, maxHourlyUsd: cap,
      ...(maxMinutes !== undefined && { maxMinutes }),
      ...(preferredAccess && { accessMode: preferredAccess }),
      ...(quote.launch === 'aws' ? { region: quote.region } : { location: quote.region }),
    });
  }
  app.post('/marketplace/start', { config: { rateLimit: { max: 10 } } }, (request, reply) => launch(request, reply, false));
  app.post('/sessions/start', { config: { rateLimit: { max: 10 } } }, (request, reply) => launch(request, reply, true));
}
