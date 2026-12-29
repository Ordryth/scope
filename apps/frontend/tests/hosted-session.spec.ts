import { expect, test } from '@playwright/test';

test('hosted sign-in preserves a job link, explains a verified queue delay and signs out', async ({
  page,
}) => {
  const origin = 'http://127.0.0.1:5189';
  const job = '/jobs/job_queue_test';
  const queuedAt = new Date(Date.now() - 125000).toISOString();
  let signedIn = false;
  let reason: string | null = null;
  await page.route(origin + '/v1/**', async (route) => {
    const req = route.request();
    expect(req.headers().authorization).toBeUndefined();
    const url = new URL(req.url());
    switch (url.pathname) {
      case '/v1/auth/login':
        expect(url.searchParams.get('returnTo')).toBe(job);
        signedIn = true;
        return route.fulfill({
          status: 302,
          headers: { location: job, 'set-cookie': 'stage=1; HttpOnly; SameSite=Lax; Path=/' },
        });
      case '/v1/auth/logout':
        expect(req.method()).toBe('POST');
        signedIn = false;
        return route.fulfill({ status: 204, headers: { 'set-cookie': 'stage=; Max-Age=0; Path=/' } });
      case '/v1/me':
        return signedIn
          ? route.fulfill({
              json: {
                org: { id: 'org_demo', name: 'Demo' },
                user: { email: 'member@example.org', role: 'member' },
              },
            })
          : route.fulfill({ status: 401, json: {} });
      case '/v1' + job:
        return route.fulfill({
          json: {
            id: 'job_queue_test',
            deploymentId: 'dep_test',
            status: 'queued',
            queuedAt,
            createdAt: queuedAt,
            execution: { spot: true },
            statusReason: reason,
            input: {},
          },
        });
      default:
        return route.fulfill({ json: { messages: [], caughtUp: true, terminal: true } });
    }
  });
  await page.goto(origin + job);
  await expect(page.getByLabel('Workspace API key')).toHaveCount(0);
  await page.getByRole('link', { name: 'Continue with email' }).click();
  await expect(page.getByText(/Queued for 2m/)).toBeVisible();
  await expect(page.getByText(/Last checked by dashboard/)).toBeVisible();
  await expect(page.getByText(/check the GPU quota/)).toHaveCount(0);
  reason = 'Spot GPU quota exceeded';
  await expect(page.getByText(reason)).toBeVisible();
  await expect(page.getByText(/check the GPU quota/)).toBeVisible();
  await page.reload();
  await expect(page.getByText(reason)).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Continue with email' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Job details' })).toHaveCount(0);
});
