import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Database } from '@scope/db';
import { active } from '@scope/desktop';
import { ApiError } from '@scope/shared';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import type { registerAwsNotebooks } from './aws-notebooks.js';
import type { registerDesktop } from './desktop/index.js';
import { sessionUser } from './identity.js';
import type { registerRunpod } from './runpod.js';
import type { sshWorkstationHandlers } from './ssh-workstations.js';
import { requireGpuAccess } from '../middleware/auth.js';

const params = z.object({ provider: z.enum(['aws', 'runpod', 'desktop', 'workstation']), id: z.string().uuid() });

export function registerSessions(app: FastifyInstance, db: Database, handlers: {
  aws: ReturnType<typeof registerAwsNotebooks>;
  runpod: ReturnType<typeof registerRunpod>;
  desktop: ReturnType<typeof registerDesktop>;
  workstation: ReturnType<typeof sshWorkstationHandlers>;
}) {
  function desktopSession(s: Awaited<ReturnType<typeof handlers.desktop.details>>) {
    return { ...s, gpuName: s.gpuType.toUpperCase(), accessMode: 'desktop', canStop: active.some(status => status === s.status) };
  }
  async function identify(request: FastifyRequest) {
    const user = await sessionUser(db, request);
    if (!user) throw new ApiError('UNAUTHORIZED', 'Sign in to manage GPU sessions.');
    if (request.method === 'POST') requireGpuAccess(user.role);
    request.orgId = user.orgId;
    request.userId = user.id;
  }
  app.get('/sessions/workstations', async request => {
    await identify(request);
    return handlers.workstation.list(request);
  });
  app.get('/sessions/:provider/:id', async request => {
    await identify(request);
    const { provider } = validate(params, request.params);
    if (provider !== 'desktop') return handlers[provider].details(request);
    const session = desktopSession(await handlers.desktop.details(request));
    return {
      session,
      access: session.status === 'running' ? { desktopManageUrl: '/desktop/connect/' + session.id } : null,
    };
  });
  app.post('/sessions/:provider/:id/stop', { config: { rateLimit: { max: 15 } } }, async request => {
    await identify(request);
    const { provider } = validate(params, request.params);
    if (provider !== 'desktop') return handlers[provider].stop(request);
    return { session: desktopSession(await handlers.desktop.stop(request)) };
  });
  app.post('/sessions/:provider/:id/extend', { config: { rateLimit: { max: 15 } } }, async request => {
    await identify(request);
    const { provider } = validate(params, request.params);
    if (provider === 'aws' || provider === 'runpod') return handlers[provider].extend(request);
    throw new ApiError('BAD_REQUEST', 'This session cannot be extended.');
  });
}
