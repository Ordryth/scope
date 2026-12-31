import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';

// Hosted-session tests intercept their own API calls. These requests exercise
// the real Next server against an anonymous catalog without a cloud account.
const gpu = { type: 'l4', name: 'NVIDIA L4', vram: 24 };
const catalog = createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/v1/gpus') {
    res.end(JSON.stringify({ gpus: [{ ...gpu, bestPrice: null, bestSpotPrice: null }] }));
  } else if (req.url === '/v1/gpus/l4') {
    res.end(JSON.stringify({ ...gpu, providers: [], listings: [] }));
  } else {
    res.statusCode = req.url === '/v1/gpus/offline' ? 503 : 404;
    res.end('{}');
  }
});

test.beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    catalog.once('error', reject);
    catalog.listen(5191, '127.0.0.1', resolve);
  });
});
test.afterAll(async () => {
  await new Promise<void>(resolve => catalog.close(() => resolve()));
});
test.use({ baseURL: 'http://127.0.0.1:5189', javaScriptEnabled: false });
const origin = 'https://scope.example.test';

test('public pages include readable HTML, canonical links and share metadata without JavaScript', async ({ page }) => {
  for (const path of ['/', '/gpus', '/gpus/l4', '/pricing', '/setup/cli', '/setup/cloud']) {
    const response = await page.goto(path + '?ref=shared');
    expect(response?.status()).toBe(200);
    await expect(page.locator('h1')).toBeVisible();
    await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', origin + path);
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', origin + '/scope-social.png');
    await expect(page.locator('meta[name=description]')).toHaveCount(1);
    if (path === '/gpus') await expect(page.locator('a[href="/gpus/l4"]')).toBeVisible();
    if (path === '/gpus/l4') {
      await expect(page).toHaveTitle(/NVIDIA L4/);
      await expect(page.getByText(/24 GB of GPU memory/)).toBeVisible();
    }
  }
});

test('sitemap lists real public pages and private, missing and unavailable pages stay out of search', async ({ request, page }) => {
  const robots = await request.get('/robots.txt');
  expect(await robots.text()).toContain('Sitemap: ' + origin + '/sitemap.xml');
  const sitemap = await request.get('/sitemap.xml');
  expect(sitemap.headers()['content-type']).toContain('application/xml');
  const entries = [...(await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
  expect(entries.sort()).toEqual(['/', '/gpus', '/gpus/l4', '/pricing', '/setup/cli', '/setup/cloud', '/setup/mcp'].map(path => origin + path));
  for (const [path, status] of [['/login', 200], ['/jobs/private', 200], ['/missing', 404], ['/gpus/missing', 404], ['/gpus/offline', 503]] as const) {
    expect((await page.goto(path))?.status()).toBe(status);
    await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
    await expect(page.locator('link[rel=canonical]')).toHaveCount(0);
  }
});

test.describe('Marketplace hydration', () => {
  test.use({ javaScriptEnabled: true });

  test('reuses server-rendered GPU data and fetches only the active view', async ({ page }) => {
    const calls: string[] = [];
    await page.route('**/v1/**', route => {
      const path = new URL(route.request().url()).pathname;
      calls.push(path);
      if (path === '/v1/me') return route.fulfill({ status: 401, json: {} });
      if (path === '/v1/gpus/l4') return route.fulfill({ json: { ...gpu, providers: [], listings: [] } });
      if (path === '/v1/pricing') return route.fulfill({ json: { offers: [], pricing: [] } });
      return route.fulfill({ json: { providers: [] } });
    });
    await page.goto('/gpus/l4');
    const refresh = page.getByRole('button', { name: 'Refresh prices' });
    await expect(refresh).toBeEnabled();
    await refresh.click();
    await expect.poll(() => calls.filter(p => p === '/v1/gpus/l4').length).toBe(1);
    expect(calls).not.toContain('/v1/pricing');
    expect(calls).not.toContain('/v1/hardware');
    await page.goto('/gpus');
    await expect(page.getByRole('heading', { name: 'GPU comparison' })).toBeVisible();
    await page.getByRole('button', { name: 'Provider status' }).click();
    await expect(page.getByRole('columnheader', { name: 'Price feed' })).toBeVisible();
    expect(calls).toContain('/v1/pricing');
    expect(calls).toContain('/v1/providers');
    expect(calls).not.toContain('/v1/gpus');
    expect(calls).not.toContain('/v1/hardware');
    await page.getByRole('button', { name: 'Hardware', exact: true }).click();
    await expect.poll(() => calls.filter(p => p === '/v1/hardware').length).toBe(1);
  });
});
