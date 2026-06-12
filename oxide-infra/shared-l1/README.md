# shared-l1

The shared, version-independent L1 contracts every oxide version's bridge references, plus the forge project and deploy that stand them up **once per account**. This repo owns these contract sources outright.

These three are version-independent — they bridge an ERC20 and validate AWS Nitro attestations, neither of which is tied to a rollup version — so all versions share one set. Each oxide version's per-version deploy reads their addresses from SSM and wires its own portal to them.

| Contract | Constructor | SSM handle written |
| --- | --- | --- |
| `OxideTestERC20` (bridge underlying, 6 decimals) | `("Test", "TST", deployer)` | `/oxide/<env>/l1/test-token-address` |
| `CertManager` (AWS Nitro root baked into the constructor; Jacobian P-384 path) | `()` | `/oxide/<env>/l1/cert-manager` |
| `NitroValidator` | `(certManager)` | `/oxide/<env>/l1/nitro-validator` |

## Layout

```
foundry.toml            # solc 0.8.30, evm_version osaka; [rpc_endpoints] + [etherscan] aliases
package.json            # @aztec/l1-artifacts (supplies @aztec/mock/TestERC20.sol + OZ/forge-std)
lib/nitro-validator/    # submodule: @nitro-validator/* primitives + nested solidity-lib (@solarity/*)
src/oxide/
  mocks/OxideTestERC20.sol
  lib/{CertManager,NitroValidator,ECDSA384Jacobian}.sol   # the Jacobian-path forks
script/DeploySharedL1.s.sol
bootstrap.sh            # submodule init + yarn install + forge build
```

## Build

```bash
./bootstrap.sh          # submodule init + yarn install + forge build
./bootstrap.sh format   # forge fmt   (--check to verify only)
```

`@nitro-validator/*` and `@solarity/*` come from the `nitro-validator` submodule (and its nested `solidity-lib`); `@aztec/*` and OpenZeppelin come from `@aztec/l1-artifacts` via yarn. The submodule's own same-named `CertManager.sol` / `NitroValidator.sol` are skipped from compilation so the forks under `src/oxide/lib` are the only ones built — its primitives are still pulled in as their dependencies.

## Deploy

Hand-run, once per account, by an SSO Admin — it broadcasts real L1 transactions from the funded deployer EOA and verifies the deployed source on the block explorer. Prerequisite: the account bootstrap has been applied and `scripts/seed-secrets.sh` has seeded `oxide/<env>/{bridge-deployer-key,l1-rpc-url,etherscan-api-key}`.

```bash
export AWS_PROFILE=oxide        # SSO Admin on the target account
scripts/shared-l1.sh --plan     # dry run: guards + fork simulation, no broadcast, no writes
scripts/shared-l1.sh            # broadcast + verify, then publish the three SSM handles
```

The deploy is idempotent on the three SSM handles: once they exist, a re-run is a no-op (pass `--force` to redeploy). If a broadcast succeeds but an explorer verify call flakes, recover with `scripts/shared-l1.sh --verify-only` — it re-submits verification for the addresses already in SSM without redeploying.

Secrets are handled without touching argv or shell history: the RPC URL (which carries a provider API key) and the Etherscan key are passed via the environment behind the `[rpc_endpoints]` / `[etherscan]` aliases, and the deployer key is imported into an ephemeral, password-protected keystore under a 0600 temp dir that is shredded on exit.

## Notes

- **The forks are the Jacobian P-384 path.** `CertManager` / `NitroValidator` here route signature verification through `ECDSA384Jacobian`, cutting a P-384 verify from ~50.9M to ~11.5M gas. The AWS Nitro root is a compile-time constant in `CertManager`'s constructor, so it needs no args and no post-deploy seeding.
- **One Nitro trust anchor across versions.** All versions share this one cert manager / validator, so they share one AWS Nitro root of trust — fine for dev/test; revisit if a version needs cert isolation.
