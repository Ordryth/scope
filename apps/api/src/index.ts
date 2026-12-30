import { z } from 'zod';
import { createDatabase } from '@scope/db';
import { createJobQueue, redisConnection } from '@scope/queue';
import { Redis } from 'ioredis';
import { requiredEnv } from '@scope/shared';
import { configuredProvider } from './services/aws-provider.js';
import { marketplace } from './market/config.js';
import { buildServer } from './server.js';
import { checkReadiness } from './services/readiness.js';

const port = z.coerce.number().int().min(1).max(65535).parse(process.env.API_PORT ?? process.env.PORT ?? 3000);
const databaseUrl = requiredEnv('DATABASE_URL');
const redisUrl = requiredEnv('REDIS_URL');
const queue = createJobQueue(redisUrl);
const rateLimitRedis = new Redis({ ...redisConnection(redisUrl), maxRetriesPerRequest: 1, commandTimeout: 3000, enableOfflineQueue: false });
const database = createDatabase(databaseUrl);
const aws = configuredProvider();
const app = buildServer(checkReadiness(database, queue), { db: database.db, queue, rateLimitRedis, aws, market: marketplace(aws) });
queue.on('error', err => app.log.error({ err }, 'Queue connection error'));
rateLimitRedis.on('error', () => app.log.warn('Request limit store unavailable'));
app.addHook('onClose', async () => { aws?.close(); rateLimitRedis.disconnect(); await Promise.all([queue.close(), database.close()]); });

async function stop() {
  try { await app.close(); }
  catch (err) { app.log.error({ err }, 'Shutdown failed'); process.exitCode = 1; }
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
try {
  await app.listen({ host: process.env.API_HOST ?? process.env.HOST ?? '127.0.0.1', port });
} catch (err) {
  app.log.error({ err }, 'Startup failed');
  process.exitCode = 1;
  await stop();
}
