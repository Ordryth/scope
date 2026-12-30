import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

test('a visitor can download the CLI and copy commands for either operating system', async ({ page, context, request }) => {
  const local = 'http://127.0.0.1:5189';
  const canonical = 'https://scope.example.test';
  const { version } = JSON.parse(readFileSync(new URL('../../cli/package.json', import.meta.url), 'utf8'));
  const file = '/downloads/scope-cli-' + version + '.tgz';
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: local });
  await page.route(local + '/v1/me', route => route.fulfill({ status: 401, json: {} }));
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(local);
  await page.getByRole('link', { name: 'Install the CLI' }).click();
  await expect(page.getByRole('heading', { name: 'Set up the SCOPE CLI' })).toBeVisible();
  for (const [platform, suffix] of [['Windows (PowerShell)', '.cmd'], ['macOS / Linux', '']]) {
    await page.getByRole('button', { name: platform, exact: true }).click();
    await page.getByRole('button', { name: 'Copy install commands' }).click();
    await expect.poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll('\r\n', '\n'))).toBe(
      `npm${suffix} install --global '${canonical}${file}'\nscope${suffix} --version`,
    );
    await page.getByRole('button', { name: 'Copy price lookup' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(
      `scope${suffix} config set apiUrl '${canonical}'`,
    );
  }
  await page.getByText('Install from a downloaded file', { exact: true }).click();
  const download = page.getByRole('link', { name: /^Download scope-cli-/ });
  await expect(download).toHaveAttribute('href', file);
  const response = await request.get(local + file);
  expect(response.status()).toBe(200);
  expect([...(await response.body()).subarray(0, 2)]).toEqual([0x1f, 0x8b]);
  await expect(page.getByRole('link', { name: 'Create a job-runner key' })).toHaveAttribute('href', '/settings?key=runner');
  await expect(page.getByRole('link', { name: 'Open the first-job walkthrough' })).toHaveAttribute('href', '/setup/first-job');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('each cloud guide opens from CLI setup and copies commands for the selected shell', async ({ page, context }) => {
  const origin = 'http://127.0.0.1:5189';
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await page.route(origin + '/v1/me', route => route.fulfill({ status: 401, json: {} }));
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(origin + '/setup/cli');
  await page.getByRole('button', { name: 'macOS / Linux' }).click();
  const nav = page.getByRole('navigation', { name: 'Cloud CLI guides' });
  await expect(nav.getByRole('link')).toHaveCount(5);
  await nav.getByRole('link', { name: 'Microsoft Azure' }).click();
  await expect(page.getByRole('button', { name: 'macOS / Linux (Bash)' })).toHaveAttribute('aria-pressed', 'true');
  const providers = page.getByRole('navigation', { name: 'Provider setup guides' });
  for (const [name, button, command] of [
    ['Microsoft Azure', 'Copy commands · Create an empty GPU pool', '--target-dedicated-nodes 0'],
    ['AWS', 'Copy image commands', 'jq -er .repository'],
    ['Google Cloud', 'Copy commands · Authorize the runner and sign in locally', '--impersonate-service-account='],
    ['CoreWeave', 'Copy commands · Create the runner namespace and check access', 'auth can-i list pods --all-namespaces'],
    ['Lambda', 'Copy commands · Check your Lambda GPU capacity', 'read -rs -p'],
  ]) {
    await providers.getByRole('link', { name, exact: true }).click();
    await page.getByRole('button', { name: button, exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(command);
    await page.getByRole('button', { name: 'Copy job submission' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('scope run MODEL --connection CONNECTION_ID --no-spot --wait');
  }
  await page.getByRole('button', { name: 'Windows (PowerShell)' }).click();
  await page.getByRole('button', { name: 'Copy commands · Check your Lambda GPU capacity' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('Read-Host');
  await page.getByRole('button', { name: 'Copy job submission' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('scope.cmd run');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.goBack();
  await expect(providers.getByRole('link', { name: 'CoreWeave' })).toHaveAttribute('aria-current', 'location');
});
