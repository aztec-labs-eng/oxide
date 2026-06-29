# Environment-level deployment

Deployment splits into **env** (shared infra, once per env) and **version** (portal, pool, refund verifiers, L2 token, enclave). This doc = env only.

## Decisions
Single env resolver, re-pointed per version · pin v0.8 EntryPoint `0x4337…F108` (don't deploy it) · one EC2 host, public EIP + CloudFront, no ALB · real ENS v2, name owned by the deploy key.

## Keys (5 distinct; Secrets Manager)
- **Deploy key** — owns ENS name (one-time `setResolver`), broadcasts env deploys.
- **Registry `domainOwner`** — signs `NameClaim`s (held by account-service).
- **Paymaster `signer`** — (account-service).
- **Resolver-record owner EOA** — `msg.sender` of signup/updates, owns DepositFeeStore (used by orchestrator).
- **Resolver circuit key** — secp256k1, pubkey stored in the record (resolver-service).

Plus funded bundler EOA + resolver L2 account.

## Env-shared vs version
- **Env L1:** resolver-proof verifier, Registry, Paymaster, AccountFactory, DepositFeeStore.
- **Version L1:** Pool, SubsidyManager, refund verifiers, TEEPortal.
- **Resolver record:** signed up at env time with a placeholder pool; every version re-points via `updateResolverDepositPool` (no first-version special case).

## Workstreams
1. **Env contracts** — TS step (reuse `deploy_*.ts`): verifier → Registry → Paymaster(`ENTRY_POINT`) → AccountFactory → DepositFeeStore(owner = record-owner, seed fees). Store to `/oxide/<env>/shared/*`. Precondition: EntryPoint exists on-chain.
2. **Keys/secrets** — generate the 5 keys before the address-pinning deploys; fund bundler, Paymaster (EntryPoint deposit), resolver L2, record-owner.
3. **ENS** — deploy key sets Registry as the name's wildcard (ENSIP-10) resolver via `--ens-version`: v1 = `setResolver(node,addr)` on the classic registry/NameWrapper; v2 = `setResolver(id,addr)` on the ENS v2 per-name registry (`findTokenId(label)`, ERC-1155 token id). `--ens-registry` is the governing registry for the chosen version.
4. **Hosting** — both on one EC2 service host, **no ALB**. resolver-service **public via CloudFront** (trusted HTTPS on its `*.cloudfront.net` name, no custom domain/Route53) with the host's stable EIP DNS as the HTTP origin; the host SG opens `:8081` only to the CloudFront prefix list. account-service **public directly on the EIP (`:8082`)** — acceptable only because this env is Sepolia (it verifies nothing, but testnet sponsorships/name-claims cost nothing real; gating is required before any real-value/mainnet exposure). `HTTP_HOST=0.0.0.0`, per-version `dataDir`, durable EBS. Each service runs as a Docker container managed by a systemd unit (`docker run` under systemd) — keeping it on its image's glibc + native addons rather than the host's, which the resolver's bb.js native module requires.
5. **Config/lifecycle** — account-service starts at env time; resolver-service is provisioned at env time but starts at first version (needs the L2 Publisher config). `resolverSignup` (placeholder pool) runs at env time.
6. **Discovery** — required top-level `shared` block in `<env>.json` (keep `schemaVersion '2'`); shared publish helper. A standalone migration script (run manually after deploy, not part of the orchestrator) backfills old docs with zero addresses. Add an `EnvState` SSM accessor + env teardown.
7. **Orchestrator** — `deploy/env`: keys → verify EntryPoint → contracts → ENS → `resolverSignup` → images → hosts → publish `shared`. Idempotent + `--force`.
8. **Docs** — update `oxide.md` (lockstep rule).

## The seam (version step)
The per-version deploy's final step (`07-resolver-cutover`) makes a deployed version live for stealth deposits: re-point the env resolver record's pool to that version's Pool (`updateResolverDepositPool`, signed by the record-owner key), then start resolver-service against the version's publisher config — its Aztec node, L2 Publisher, sponsored FPC — on a version-scoped `dataDir`. Upstream steps feed it: `01-l1` records the Pool and SubsidyManager, `02-l2` deploys and records the L2 Publisher, and the published version tuple carries both Pool and L2 Publisher. It runs after the version's smoke test, so users only reach a version once it is validated; both halves are idempotent. Until a version runs this, the resolver record points at the signup-time placeholder and resolution reverts.
