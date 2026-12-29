import { z } from 'zod';
import { createDatabase } from '@scope/db';
import { createJobQueue } from '@scope/queue';
import { requiredEnv } from '@scope/shared';
import { buildServer } from './server.js';
import { checkReadiness } from './services/readiness.js';

const port = z.coerce.number().int().min(1).max(65535).parse(process.env.API_PORT ?? process.env.PORT ?? 3000);
const databaseUrl = requiredEnv('DATABASE_URL');
const queue = createJobQueue(requiredEnv('REDIS_URL'));
const database = createDatabase(databaseUrl);
const app = buildServer(checkReadiness(database, queue));
queue.on('error', err => app.log.error({ err }, 'Queue connection error'));
app.addHook('onClose', async () => { await Promise.all([queue.close(), database.close()]); });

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
