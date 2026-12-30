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
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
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
