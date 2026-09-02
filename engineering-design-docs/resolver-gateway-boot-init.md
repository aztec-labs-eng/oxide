# Resolver gateway boot-time initialization

## Problem

The gateway does no prover setup at boot. The first resolve on each new environment pays the Barretenberg backend spawn and singleton creation inside the request, plus serial secret fetches at startup. Lambda's init phase has boosted CPU, and the Lambda Web Adapter gates traffic on `/health` — the work belongs there. Also, bb.js silently falls back to WASM proving (~2× slower) if the native binary is not found.

## Goal

The prover backend runs and is asserted native before an environment serves. Full proof-readiness (CRS map, proving key) comes only from the throwaway proof on provisioned environments (resolver-gateway-provisioned-concurrency.md); on-demand environments accept the small first-proof cost of mapping the baked CRS file — no network, no decompression.

## Design

Do backend setup during boot, before the HTTP listener opens, pinned to the native backend. Fail closed: if warm-up fails, the process exits and the environment is recycled unserved.

## Implementation

1. **Parallel secrets** (`resolver-service/src/aws_secrets.ts`): replace the serial await-in-loop with one `Promise.all`. No interface change.
2. **`warmProver` in resolver-proof** (`resolver-proof/src/index.ts`): export `warmProver({ threads?, logger? })` calling `Barretenberg.initSingleton({ threads, logger, backend: BackendType.NativeUnixSocket })`. The explicit backend makes a missing `bb` binary a loud startup failure, not a silent WASM fallback. The singleton is first-caller-wins for `threads`, so boot MUST pass the configured value; `generateResolutionProof` then reuses the instance.
3. **Boot hook** (`resolver-service/src/gateway_runner.ts`): in `runGateway`, before `startGateway`, `await warmProver({ threads: config.proverThreads })` under a 20 s timeout — below the 30 s function timeout that bounds a cold invoke, so the application controls the failure path, not the platform. On rejection or timeout, log and rethrow so `main.ts` exits non-zero — the listener never opens, `/health` never passes, and Lambda recycles the environment.
4. **Image** (`resolver-service/Dockerfile`, `deploy/services/aws/lib.sh`): set `ENV BB_BINARY_PATH=` the amd64 `bb` inside resolver-proof's nested `@aztec/bb.js`; add `--platform linux/amd64` to the image build so an arm64 host cannot produce an unrunnable image.
5. **Log line**: `warmProver` logs the selected backend and thread count once at boot — a positive signal that native proving is active.

## Validation

- Unit: `warmProver` rejects on an invalid binary path; the listener does not open when `warmProver` rejects.
- Builds, tests, lint, and format pass for both packages.
- Image: assert at build time that `BB_BINARY_PATH` exists in the runtime layer.
- Dev: boot logs show the native-backend line; a deploy with a broken `BB_BINARY_PATH` fails health checks instead of serving slowly.

## Out of scope

Throwaway warm-up proofs (provisioned-concurrency design); memory/thread sizing (multicore design).
