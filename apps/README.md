# `apps/` — deployable static sites

Top-level home for the two browser-facing artifacts that fall out of the dev pipeline.

| App | What it is | Eventual content |
| --- | --- | --- |
| `registration-ui/` | Vite + React shell. Renders the title `Oxide TEE Registration (dev)` and the current portal address from `dev.json`. | Wallet flow, end-to-end TEE registration pipeline, archiver Lambda. |
| `predicate-docs/`  | Plain static HTML. Renders the title `Predicate: MockPredicate(true)` and the current portal address from `dev.json`. | Live predicate semantics, on-chain verify status. |

Both ship as deployable *shells* so the deploy's static-site sync has something to push at the buckets provisioned by oxide-infra's `static-site` module (one per app). The shells are not placeholders for visual design work — they are functional smoke targets. The portal address rendered on each page should always match the current `dev.json` entry; a wrong address is a real signal that env-registry refresh broke.

## Why `apps/` lives at the repo root

`apps/` is intentionally **not** part of the `yarn-project/` workspace.

- The frontends pull in browser-shaped dependencies (Vite, React, Playwright) that have nothing to do with the Aztec / TEE protocol packages under `yarn-project/`. Mixing the two would force `yarn install` in `yarn-project/` to drag in the entire frontend toolchain, and vice versa.
- Each app is self-contained: its own `package.json`, lockfile, and build. `cd apps/<app> && yarn install && yarn build` is the only entrypoint the deploy needs.
- `predicate-docs/` has no build step at all — it's static HTML. Folding it into a Node workspace would be needless ceremony.

If a future app does need to share TypeScript code with `yarn-project/`, the cleanest path is to publish that code from `yarn-project/` (or extract it into its own workspace) rather than restructure `apps/`.

## `dev.json` URL resolution

Both apps read the env-registry document published by the deploy's env-registry step. The URL each app fetches is **relative by default** (`/dev.json`) and overridable per-app:

- `registration-ui/` — build-time `VITE_ENV_REGISTRY_URL` env var. The static-site sync sets it to the env-registry CloudFront URL.
- `predicate-docs/` — runtime `window.__ENV_REGISTRY_URL__` global. The static-site sync writes this into a generated config snippet next to `index.html`, or syncs `dev.json` into the predicate-docs bucket and lets the default relative URL resolve.

Once the env-registry lives behind a stable root-domain CNAME, the defaults can be hardcoded.

## Tests

`registration-ui/tests/landing.spec.ts` is a Playwright smoke test: it builds the app, serves it with `vite preview`, intercepts the `dev.json` fetch with a fixture under `tests/fixtures/dev.json`, and asserts the rendered portal address matches `/^0x[0-9a-fA-F]{40}$/`. Run it with `yarn workspace … test` after `npx playwright install chromium`.

`predicate-docs/` is pure HTML, so it has no per-app test runner; the post-deploy smoke (`registration-ui/tests/post-deploy.spec.ts`) checks it live alongside `registration-ui/`.
