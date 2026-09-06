# `apps/` — deployable static sites

Top-level home for the browser-facing artifact that falls out of the dev pipeline.

| App | What it is | Eventual content |
| --- | --- | --- |
| `registration-ui/` | Vite + React shell. Renders the title `Oxide TEE Registration (dev)` and one row for each entry of `dev.v4.json`: label, portal address, last update time, and short commit SHA. | Wallet flow, end-to-end TEE registration pipeline, archiver Lambda. |

It ships as a deployable *shell* so the deploy's static-site sync has something to push at the bucket provisioned by the infra `static-site` module. The shell is not a placeholder for visual design work. It is a functional smoke target. The portal addresses on the page must match the entries of `dev.v4.json`. A wrong or missing address is a real signal that the deployment-env-manifest publish is broken.

## Why `apps/` lives at the repo root

`apps/` is intentionally **not** part of the `yarn-project/` workspace.

- The frontend pulls in browser-shaped dependencies (Vite, React, Playwright) that have nothing to do with the Aztec / TEE protocol packages under `yarn-project/`. Mixing the two would force `yarn install` in `yarn-project/` to drag in the entire frontend toolchain, and vice versa.
- The app is self-contained: its own `package.json`, lockfile, and build. `cd apps/registration-ui && yarn install && yarn build` is the only entrypoint the deploy needs.

If a future app does need to share TypeScript code with `yarn-project/`, the cleanest path is to publish that code from `yarn-project/` (or extract it into its own workspace) rather than restructure `apps/`.

## `dev.v4.json` URL resolution

The app reads the deployment-env-manifest document that the deploy's `05-manifest` step publishes: `{ "schemaVersion": "4", "deployments": [ … ] }`, one self-contained entry per portal. The reader rejects any other `schemaVersion` and a missing or empty `deployments` array. From each entry it reads only `portal`, `label`, `gitSha`, and `updatedAt`.

The default URL is relative (`/dev.v4.json`). The build-time `VITE_DEPLOYMENT_ENV_MANIFEST_URL` env var overrides it. Set it to the CloudFront URL of the manifest when you build for a deployed site.

When the deployment-env-manifest gets a stable root-domain CNAME, hardcode the default.

## Tests

`registration-ui/tests/landing.spec.ts` is a Playwright smoke test. It builds the app, serves it with `vite preview`, and intercepts the `dev.v4.json` fetch with the fixture `tests/fixtures/dev.v4.json`. It asserts that the page renders one `portal-address` for each fixture entry, in fixture order, and that each one matches `/^0x[0-9a-fA-F]{40}$/`. Run `npx playwright install chromium` once, then `yarn test`.

`registration-ui/tests/post-deploy.spec.ts` is the live post-deploy smoke. It asserts the same invariant against the deployed site for at least one portal address. Run it with `REGISTRATION_UI_URL=<site url> yarn playwright test --config=playwright.post-deploy.config.ts`.
