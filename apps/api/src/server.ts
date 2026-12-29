import Fastify from 'fastify';
import { registerErrors } from './middleware/errors.js';
import { registerHealth } from './routes/health.js';

/** Build the API with an injectable PostgreSQL and Redis readiness check. */
export function buildServer(ready: () => Promise<void>) {
  const app = Fastify({ logger: true });
  registerErrors(app);
  registerHealth(app, ready);
  return app;
}
