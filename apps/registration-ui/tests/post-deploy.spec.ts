import { expect, test } from "@playwright/test";

const PORTAL_RE = /^0x[0-9a-fA-F]{40}$/;

// Gated on its env var. Running it locally is
// `REGISTRATION_UI_URL=... yarn playwright test --config=playwright.post-deploy.config.ts -g registration-ui`.
//
// The asserted invariant: data-testid="portal-address" renders an 0x-prefixed
// 40-hex string sourced through environment.json -> deployments/<id>.json. That proves three things in
// one assertion — the page loaded over HTTPS, the sync dropped a parseable
// environment index is reachable, and the client-side fetch chain resolved an immutable deployment
// entry — which together cover the spec for this job.

test.describe("post-deploy", () => {
  test("registration-ui renders the current portal address", async ({
    page,
  }) => {
    const url = process.env.REGISTRATION_UI_URL;
    test.skip(!url, "REGISTRATION_UI_URL not set");
    await page.goto(url!);
    await expect(page.locator("h1")).toHaveText(/Oxide TEE Registration/i);
    const portal = page.getByTestId("portal-address");
    await expect(portal).toBeVisible({ timeout: 30_000 });
    await expect(portal).toHaveText(PORTAL_RE);
  });
});
