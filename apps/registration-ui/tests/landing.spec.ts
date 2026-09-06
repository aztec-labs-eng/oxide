import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const FIXTURE = fileURLToPath(new URL('./fixtures/dev.v4.json', import.meta.url));
const PORTAL_RE = /^0x[0-9a-fA-F]{40}$/;

type Fixture = { deployments: { portal: string }[] };

test('landing page renders one row per deployment from the v4 deployment-env-manifest', async ({ page }) => {
  const fixture = await readFile(FIXTURE, 'utf8');
  const expectedPortals = (JSON.parse(fixture) as Fixture).deployments.map(d => d.portal);
  await page.route('**/dev.v4.json', route => route.fulfill({ contentType: 'application/json', body: fixture }));

  await page.goto('/');

  await expect(page.locator('h1')).toHaveText('Oxide TEE Registration (dev)');

  const portals = page.getByTestId('portal-address');
  await expect(portals).toHaveCount(expectedPortals.length);
  await expect(portals).toHaveText(expectedPortals);
  for (const text of await portals.allTextContents()) {
    expect(text).toMatch(PORTAL_RE);
  }
});

test('landing page rejects a deployment-env-manifest with two entries for one portal', async ({ page }) => {
  const fixture = JSON.parse(await readFile(FIXTURE, 'utf8')) as Fixture;
  const [first] = fixture.deployments;
  const twin = { ...first, portal: first.portal.toUpperCase().replace('0X', '0x'), label: 'twin' };
  const body = JSON.stringify({ schemaVersion: '4', deployments: [first, twin] });
  await page.route('**/dev.v4.json', route => route.fulfill({ contentType: 'application/json', body }));

  await page.goto('/');

  await expect(page.getByTestId('deployments-error')).toContainText('share portal');
  await expect(page.getByTestId('portal-address')).toHaveCount(0);
});

test('landing page rejects a deployment-env-manifest that is not schema 4', async ({ page }) => {
  const legacy = JSON.stringify({ schemaVersion: '3', deployments: [{ portal: '0x' + '1'.repeat(40) }] });
  await page.route('**/dev.v4.json', route => route.fulfill({ contentType: 'application/json', body: legacy }));

  await page.goto('/');

  await expect(page.getByTestId('deployments-error')).toContainText('unsupported schemaVersion "3"');
  await expect(page.getByTestId('portal-address')).toHaveCount(0);
});
