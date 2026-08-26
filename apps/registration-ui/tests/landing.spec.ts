import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const FIXTURE = fileURLToPath(new URL("./fixtures/dev.json", import.meta.url));
const DEPLOYMENT_FIXTURE = fileURLToPath(
  new URL("./fixtures/dev-deployment.json", import.meta.url),
);
const RELEASE_FIXTURE = fileURLToPath(
  new URL("./fixtures/dev-release.json", import.meta.url),
);
const PORTAL_RE = /^0x[0-9a-fA-F]{40}$/;

test("landing page renders portal address from env-manifest", async ({
  page,
}) => {
  const fixture = await readFile(FIXTURE, "utf8");
  const deployment = await readFile(DEPLOYMENT_FIXTURE, "utf8");
  const release = await readFile(RELEASE_FIXTURE, "utf8");
  await page.route("**/dev.json", (route) =>
    route.fulfill({ contentType: "application/json", body: fixture }),
  );
  await page.route("**/releases/testnet/v1.json", (route) =>
    route.fulfill({ contentType: "application/json", body: release }),
  );
  await page.route("**/deployments/dev/*.json", (route) =>
    route.fulfill({ contentType: "application/json", body: deployment }),
  );

  await page.goto("/");

  await expect(page.locator("h1")).toHaveText("Oxide TEE Registration (dev)");

  const portal = page.getByTestId("portal-address");
  await expect(portal).toBeVisible();
  await expect(portal).toHaveText(PORTAL_RE);
});
