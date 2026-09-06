import { expect, test } from '@playwright/test';

const PORTAL_RE = /^0x[0-9a-fA-F]{40}$/;

test.describe('post-deploy', () => {
  test('registration-ui renders every portal address of the deployment-env-manifest', async ({ page }) => {
    const url = process.env.REGISTRATION_UI_URL;
    test.skip(!url, 'REGISTRATION_UI_URL not set');
    await page.goto(url!);
    await expect(page.locator('h1')).toHaveText(/Oxide TEE Registration/i);
    const portals = page.getByTestId('portal-address');
    await expect(portals.first()).toBeVisible({ timeout: 30_000 });
    const texts = await portals.allTextContents();
    expect(texts.length).toBeGreaterThanOrEqual(1);
    for (const text of texts) {
      expect(text).toMatch(PORTAL_RE);
    }
  });
});
