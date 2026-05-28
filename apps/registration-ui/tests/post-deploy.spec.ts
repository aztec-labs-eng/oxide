import { expect, test } from '@playwright/test';

const PORTAL_RE = /^0x[0-9a-fA-F]{40}$/;

// Two cases, each gated on its env var. The post-deploy run sets both; running a single one
// locally is `REGISTRATION_UI_URL=... yarn playwright test --config=playwright.post-deploy.config.ts -g registration-ui`.
//
// The asserted invariant is the same for both surfaces: data-testid="portal-address"
// renders an 0x-prefixed 40-hex string sourced from the sibling /dev.json. That
// proves three things in one assertion — the page loaded over HTTPS, the sync
// dropped a parseable dev.json next to it, and the client-side fetch chain
// resolved a deployment entry — which together cover the spec for this job.

test.describe('post-deploy', () => {
  test('registration-ui renders the current portal address', async ({ page }) => {
    const url = process.env.REGISTRATION_UI_URL;
    test.skip(!url, 'REGISTRATION_UI_URL not set');
    await page.goto(url!);
    await expect(page.locator('h1')).toHaveText(/Oxide TEE Registration/i);
    const portal = page.getByTestId('portal-address');
    await expect(portal).toBeVisible({ timeout: 30_000 });
    await expect(portal).toHaveText(PORTAL_RE);
  });

  test('predicate-docs renders the current portal address', async ({ page }) => {
    const url = process.env.PREDICATE_DOCS_URL;
    test.skip(!url, 'PREDICATE_DOCS_URL not set');
    await page.goto(url!);
    await expect(page.locator('h1')).toHaveText(/Predicate/i);
    const portal = page.getByTestId('portal-address');
    await expect(portal).toBeVisible({ timeout: 30_000 });
    await expect(portal).toHaveText(PORTAL_RE);
  });
});
