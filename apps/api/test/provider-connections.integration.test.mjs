import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import { URL } from 'node:url';
import Fastify from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import {
  browserSessions, createDatabase, marketplaceQuotes, organizations, passwordCredentials, providerConnections,
  users, workspaceInvites,
} from '@scope/db';
import { registerErrors } from '../dist/middleware/error-handler.js';
import { registerIdentity } from '../dist/routes/identity.js';
import { registerMarketplace } from '../dist/routes/marketplace.js';
import { registerProviderConnections } from '../dist/routes/provider-connections.js';
import { registerTeam } from '../dist/routes/team.js';

test.skipIf(!process.env.DATABASE_URL)('workspace owners connect five providers and members can compare their prices', async () => {
  const app = Fastify();
  const database = createDatabase(process.env.DATABASE_URL);
  const { db } = database;
  const origin = 'http://127.0.0.1:5173';
  const emails = Array.from({ length: 3 }, () => randomUUID() + '@example.org');
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const project = 'scope-gpu-project';
  const tenantId = randomUUID();
  const subscriptionId = randomUUID();
  const keys = { lambda: 'test-lambda-key', azure: 'test-client-secret', coreweave: 'test-namespace-token', vast: 'test-vast-key' };
  vi.stubEnv('SCOPE_OIDC_ISSUER', undefined);
  vi.stubEnv('SCOPE_PASSWORD_AUTH', 'true');
  vi.stubEnv('SCOPE_PUBLIC_ORIGIN', origin);
  vi.stubEnv('SCOPE_PROVIDER_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  vi.stubEnv('RESEND_API_KEY', undefined);
  registerErrors(app);
  registerIdentity(app, db);
  registerProviderConnections(app, db);
  registerTeam(app, db);
  const launch = vi.fn();
  registerMarketplace(app, db, { runpod: launch, aws: launch, desktop: launch, workstation: launch });

  const json = value => globalThis.Response.json(value);
  const status = code => new globalThis.Response(null, { status: code });
  const providerFetch = vi.fn(async (url, init) => {
    const { hostname, pathname, searchParams } = new URL(url);
    expect(init.redirect).toBe('error');
    if (hostname === 'cloud.lambda.ai') {
      const auth = init.headers.authorization;
      if (auth !== 'Bearer ' + keys.lambda) return status(401);
      if (pathname === '/api/v1/instances') return json({ data: [] });
      if (pathname === '/api/v1/instance-types') return json({ data: { gpu_1x_a100_80gb: {
        instance_type: { name: 'gpu_1x_a100_80gb', description: '1x A100 80GB', price_cents_per_hour: 189, specs: { gpus: 1 } },
        regions_with_capacity_available: [{ name: 'us-west-1' }],
      } } });
    }
    if (hostname === 'oauth2.googleapis.com' && pathname === '/token') {
      expect(init.body.get('assertion')).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
      return json({ access_token: 'google-token' });
    }
    if (hostname === 'compute.googleapis.com') {
      expect(init.headers.authorization).toBe('Bearer google-token');
      expect(pathname).toContain('/projects/' + project + '/');
      if (pathname.endsWith('/regions/us-central1')) return json({
        zones: ['https://compute.googleapis.com/compute/v1/projects/' + project + '/zones/us-central1-a'],
        quotas: [{ metric: 'NVIDIA_L4_GPUS', usage: 1, limit: 1 }],
      });
      if (pathname.endsWith('/machineTypes/g2-standard-4')) return json({ name: 'g2-standard-4' });
      return status(404);
    }
    if (hostname === 'login.microsoftonline.com' && pathname === '/' + tenantId + '/oauth2/v2.0/token') {
      expect(init.body.get('client_secret')).toBe(keys.azure);
      return json({ access_token: 'azure-token' });
    }
    if (hostname === 'management.azure.com') {
      expect(init.headers.authorization).toBe('Bearer azure-token');
      expect(pathname).toContain('/subscriptions/' + subscriptionId + '/');
      if (pathname.includes('/resourcegroups/')) return json({ name: 'gpu-workloads' });
      if (searchParams.get('$filter') === "location eq 'westus'") return json({ value: [], nextLink: 'https://example.org/' });
      if (!searchParams.has('page')) return json({ value: [],
        nextLink: url + '&page=2' });
      return json({ value: [{ name: 'Standard_NC24ads_A100_v4', resourceType: 'virtualMachines', locations: ['eastus'] }] });
    }
    if (hostname === 'research-cks.k8s.us-east-01.coreweave.com' && pathname === '/api/v1/namespaces/research/pods') {
      expect(init.headers.authorization).toBe('Bearer ' + keys.coreweave);
      return json({ items: [] });
    }
    if (hostname === 'console.vast.ai') {
      expect(init.headers.authorization).toBe('Bearer ' + keys.vast);
      if (pathname === '/api/v0/users/current') return json({ username: 'scope-fixture' });
      if (pathname === '/api/v0/bundles') {
        expect(init.method).toBe('POST');
        expect(JSON.parse(init.body)).toMatchObject({ type: 'ondemand', rentable: { eq: true } });
        return json({ offers: [
          { id: 99, gpu_name: 'RTX_4090', gpu_ram: 24576, num_gpus: 1, dph_total: 0.34, geolocation: 'US' },
          { id: 100, gpu_name: 'invalid row' },
        ] });
      }
    }
    throw new Error('Unexpected provider endpoint ' + hostname + pathname);
  });
  vi.stubGlobal('fetch', providerFetch);
  const call = (method, url, cookie, payload) => app.inject({
    method, url, payload, headers: { origin, ...(cookie && { cookie }) },
  });
  async function signUp(email) {
    const response = await call('POST', '/auth/signup', undefined, { email, password: 'long workstation password' });
    expect(response.statusCode).toBe(201);
    return response.headers['set-cookie'].split(';')[0];
  }
  const base = '/provider-connections';
  try {
    const owner = await signUp(emails[0]);
    const member = await signUp(emails[1]);
    const other = await signUp(emails[2]);
    const invitation = await call('POST', '/team/invites', owner, { email: emails[1], role: 'member' });
    expect(invitation.statusCode).toBe(201);
    const token = new URL(invitation.json().inviteUrl).hash.slice(1);
    expect((await call('POST', '/team/accept', member, { token })).statusCode).toBe(200);
    expect((await call('POST', base + '/lambda', member, { apiKey: keys.lambda })).statusCode).toBe(403);
    expect(providerFetch).not.toHaveBeenCalled();
    const input = {
      lambda: { apiKey: keys.lambda },
      gcp: { serviceAccount: { type: 'service_account', project_id: project, private_key: privateKey,
        client_email: 'catalog@scope-gpu-project.iam.gserviceaccount.com', token_uri: 'https://example.org/token' } },
      azure: { tenantId, clientId: randomUUID(), clientSecret: keys.azure, subscriptionId, resourceGroup: 'gpu-workloads' },
      coreweave: { apiKey: keys.coreweave, namespace: 'research', endpoint: 'https://research-cks.k8s.us-east-01.coreweave.com' },
      vast: { apiKey: keys.vast },
    };
    for (const [provider, body] of Object.entries(input)) {
      const response = await call('POST', base + '/' + provider, owner, body);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().connection.provider).toBe(provider);
      expect(response.json().offerCount).toBeGreaterThan(0);
      for (const key of Object.values(keys)) expect(response.body).not.toContain(key);
      expect(response.body).not.toContain('PRIVATE KEY');
    }
    const invalid = await call('POST', base + '/lambda', owner, { apiKey: 'bad-key' });
    expect(invalid.statusCode).toBe(400);
    const before = providerFetch.mock.calls.length;
    const unsafe = await call('POST', base + '/coreweave', owner, { ...input.coreweave, endpoint: 'https://127.0.0.1' });
    expect(unsafe.statusCode).toBe(400);
    expect(providerFetch.mock.calls).toHaveLength(before);
    expect((await call('POST', base + '/azure', owner, { ...input.azure, location: 'westus' })).statusCode).toBe(503);
    expect(providerFetch.mock.calls.every(([url]) => new URL(url).hostname !== 'example.org')).toBe(true);

    const { currentId } = (await call('GET', '/team/workspaces', owner)).json();
    const stored = await db.select().from(providerConnections).where(eq(providerConnections.orgId, currentId));
    expect(stored).toHaveLength(5);
    expect(stored.filter(row => row.name === 'Lambda Cloud')[0].encryptedCredentials).not.toContain(keys.lambda);
    expect((await call('GET', base, member)).statusCode).toBe(403);
    expect((await call('DELETE', base + '/vast', member)).statusCode).toBe(403);
    expect((await call('GET', base, other)).json().connections).toEqual([]);
    const available = await call('GET', '/marketplace', member);
    expect(available.statusCode, available.body).toBe(200);
    const catalog = available.json();
    expect(catalog.connectedProviders.sort()).toEqual(Object.keys(input).sort());
    const options = catalog.groups.flatMap(group => group.options);
    expect(options).toContainEqual(expect.objectContaining({ provider: 'lambda', hourlyUsd: 1.89, availability: 'available', launch: null }));
    expect(options).toContainEqual(expect.objectContaining({ provider: 'gcp', hourlyUsd: 0.81, availability: 'sold-out' }));
    expect(options).toContainEqual(expect.objectContaining({ provider: 'azure', hourlyUsd: 3.67, availability: 'unknown' }));
    expect(options).toContainEqual(expect.objectContaining({ provider: 'vast', hourlyUsd: 0.34, gpu: 'RTX 4090' }));
    const vastCatalog = (await call('GET', '/marketplace?provider=vast', member)).json();
    expect(vastCatalog.groups.map(group => [group.name, group.vramGb])).toEqual([['RTX 4090', 24]]);
    expect((await call('GET', '/marketplace', other)).json().groups).toEqual([]);
    const priceOnly = options.find(option => option.provider === 'lambda');
    expect((await call('POST', '/sessions/start', member,
      { offerId: priceOnly.id, maxHourlyUsd: 1.89, accessMode: 'ssh' })).statusCode).toBe(409);
    expect(launch).not.toHaveBeenCalled();
    expect((await call('DELETE', base + '/vast', owner)).statusCode).toBe(204);
    expect((await call('GET', '/marketplace?provider=vast', member)).json().groups).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const accounts = await db.select().from(users).where(inArray(users.email, emails));
    const userIds = accounts.map(row => row.id);
    const orgIds = [...new Set(accounts.map(row => row.orgId))];
    if (userIds.length) {
      await db.delete(marketplaceQuotes).where(inArray(marketplaceQuotes.userId, userIds));
      await db.delete(providerConnections).where(inArray(providerConnections.orgId, orgIds));
      await db.delete(workspaceInvites).where(inArray(workspaceInvites.orgId, orgIds));
      await db.delete(browserSessions).where(inArray(browserSessions.userId, userIds));
      await db.delete(passwordCredentials).where(inArray(passwordCredentials.userId, userIds));
      await db.delete(users).where(inArray(users.id, userIds));
      await db.delete(organizations).where(inArray(organizations.id, orgIds));
    }
    await app.close();
    await database.close();
  }
}, 20000);
