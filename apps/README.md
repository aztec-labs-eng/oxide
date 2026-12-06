# `apps/` — deployable static sites

Top-level home for the browser-facing artifact that falls out of the dev pipeline.

| App | What it is | Eventual content |
| --- | --- | --- |
| `docs/` | VitePress public docs site for oxide.aztec-labs.com. | Integration, SDK, enclave, relayer and portal deployment guides. |
| `registration-ui/` | Vite + React shell. Renders the title `Oxide TEE Registration (dev)` and the current portal address from `dev.json`. | Wallet flow, end-to-end TEE registration pipeline, archiver Lambda. |

It ships as a deployable *shell* so the deploy's static-site sync has something to push at the bucket provisioned by the infra `static-site` module. The shell is not a placeholder for visual design work — it is a functional smoke target. The portal address rendered on the page should always match the current `dev.json` entry; a wrong address is a real signal that env-registry refresh broke.

## Why `apps/` lives at the repo root

`apps/` is intentionally **not** part of the `yarn-project/` workspace.

- The frontend pulls in browser-shaped dependencies (Vite, React, Playwright) that have nothing to do with the Aztec / TEE protocol packages under `yarn-project/`. Mixing the two would force `yarn install` in `yarn-project/` to drag in the entire frontend toolchain, and vice versa.
- The app is self-contained: its own `package.json`, lockfile, and build. `cd apps/registration-ui && yarn install && yarn build` is the only entrypoint the deploy needs.

If a future app does need to share TypeScript code with `yarn-project/`, the cleanest path is to publish that code from `yarn-project/` (or extract it into its own workspace) rather than restructure `apps/`.

## `dev.json` URL resolution

The app reads the env-registry document published by the deploy's env-registry step. The URL it fetches is **relative by default** (`/dev.json`) and overridable via the build-time `VITE_ENV_REGISTRY_URL` env var, which the static-site sync sets to the env-registry CloudFront URL.

Once the env-registry lives behind a stable root-domain CNAME, the default can be hardcoded.

## Tests

`registration-ui/tests/landing.spec.ts` is a Playwright smoke test: it builds the app, serves it with `vite preview`, intercepts the `dev.json` fetch with a fixture under `tests/fixtures/dev.json`, and asserts the rendered portal address matches `/^0x[0-9a-fA-F]{40}$/`. Run it with `yarn workspace … test` after `npx playwright install chromium`.

`registration-ui/tests/post-deploy.spec.ts` is the live post-deploy smoke that checks the same invariant against the deployed site.
