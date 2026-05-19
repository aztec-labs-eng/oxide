# `apps/` — deployable static sites

Top-level home for the two browser-facing artifacts that fall out of the dev pipeline.

| App | What it is | Real content lands in |
| --- | --- | --- |
| `registration-ui/` | Vite + React shell. Renders the title `Oxide TEE Registration (dev)` and the current portal address from `dev.json`. | Phase 5 — wallet flow, end-to-end TEE registration pipeline, archiver Lambda. |
| `predicate-docs/`  | Plain static HTML. Renders the title `Predicate: MockPredicate(true)` and the current portal address from `dev.json`. | Phase 6 — live predicate semantics, on-chain verify status. |

Both ship as deployable *shells* so cd-dev's `sync-static-sites` job has something to push at the buckets provisioned by `terraform/modules/static-site/` (instantiated for both purposes in `terraform/envs/dev/main.tf`). The shells are not placeholders for visual design work — they are functional smoke targets. The portal address rendered on each page should always match the current `dev.json` entry; a wrong address is a real signal that env-registry refresh broke.

## Why `apps/` lives at the repo root

`apps/` is intentionally **not** part of the `yarn-project/` workspace.

- The frontends pull in browser-shaped dependencies (Vite, React, Playwright) that have nothing to do with the Aztec / TEE protocol packages under `yarn-project/`. Mixing the two would force `yarn install` in `yarn-project/` to drag in the entire frontend toolchain, and vice versa.
- Each app is self-contained: its own `package.json`, lockfile, and build. `cd apps/<app> && yarn install && yarn build` is the only entrypoint cd-dev needs.
- `predicate-docs/` has no build step at all — it's static HTML. Folding it into a Node workspace would be needless ceremony.

If a future app does need to share TypeScript code with `yarn-project/`, the cleanest path is to publish that code from `yarn-project/` (or extract it into its own workspace) rather than restructure `apps/`.

## `dev.json` URL resolution

Both apps read the env-registry document published by cd-dev's `update-env-registry` job. The URL each app fetches is **relative by default** (`/dev.json`) and overridable per-app:

- `registration-ui/` — build-time `VITE_ENV_REGISTRY_URL` env var. cd-dev's static-site sync job sets it to the env-registry CloudFront URL pulled from `terraform output env_registry_dev_json_url`.
- `predicate-docs/` — runtime `window.__ENV_REGISTRY_URL__` global. cd-dev's sync job writes this into a generated config snippet next to `index.html`, or syncs `dev.json` into the predicate-docs bucket and lets the default relative URL resolve.

Once GK-606 (root domain) lands, the env-registry will live behind a stable CNAME and the defaults can be hardcoded.

## Tests

`registration-ui/tests/landing.spec.ts` is a Playwright smoke test: it builds the app, serves it with `vite preview`, intercepts the `dev.json` fetch with a fixture under `tests/fixtures/dev.json`, and asserts the rendered portal address matches `/^0x[0-9a-fA-F]{40}$/`. Run it with `yarn workspace … test` after `npx playwright install chromium`.

`predicate-docs/` is pure HTML and is covered by the cd-dev smoke job (separate follow-up) rather than a per-app test runner.
