import { expect, test, vi } from 'vitest';
import { buildServer } from '../dist/server.js';

test('health probes validate input and report the API version', async () => {
  const app = buildServer(async () => {});
  try {
    expect((await app.inject('/health')).json()).toEqual({ status: 'ok', version: '0.1.0' });
    expect((await app.inject('/ready')).json()).toEqual({ status: 'ready' });
    const invalid = await app.inject('/health?unknown=1');
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('BAD_REQUEST');
  } finally { await app.close(); }
});

test('an unavailable dependency returns 503', async () => {
  const app = buildServer(async () => { throw new Error('offline'); });
  try { expect((await app.inject('/ready')).statusCode).toBe(503); }
  finally { await app.close(); }
});

test('a failed background catalog refresh leaves the API running', async () => {
  vi.stubEnv('SCOPE_API_BACKGROUND_TASKS', 'true');
  const db = { delete: () => ({ where: async () => { throw new Error('database disconnected'); } }) };
  const app = buildServer(async () => {}, { db, queue: {}, market: {} });
  const warn = vi.spyOn(app.log, 'warn');
  try {
    await app.ready();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(
      { feed: 'catalog', error: 'Error' }, 'GPU price refresh failed',
    ));
    expect((await app.inject('/health')).statusCode).toBe(200);
  } finally {
    await app.close();
    warn.mockRestore();
    vi.unstubAllEnvs();
  }
});
