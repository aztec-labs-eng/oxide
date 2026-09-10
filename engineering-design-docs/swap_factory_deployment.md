# Swap factory deployment and replacement

`SwapEscrowFactory` is a standalone L1 deployment. `01-l1` does not deploy it. Each version stores its address at `/oxide/<deployment-env>/versions/<version>/swap-escrow-factory`. The `05-manifest` step reads that value. A new manifest Git SHA does not prove that this contract changed.

Before it publishes an entry with a swap factory, `05-manifest` checks the L1 chain, factory and implementation code, input token, implementation owner, route dependency getters, and the current escrow argument encoding and address prediction. This check also runs with `--plan`. An unavailable RPC or an incompatible factory stops publication. An entry without a swap factory can still be published. Endpoint maintenance and entry removal do not run this check.

The check establishes interface compatibility. It does not attest to all runtime bytecode or guarantee liquidity, oracle freshness, RPC state-override support, or a successful swap. Run complete wallet quote simulations before directing users to a new factory.

## Replace an incompatible production factory

1. Select the reviewed contract release that the wallet supports. Build its Solidity artifacts and TS bindings. Do not deploy arbitrary latest-main contracts under an older wallet pin. Record the release SHA, old factory, and deployment transaction.
2. Use `l1-contracts/script/DeploySwapOnWithdraw.s.sol` to simulate the deployment on mainnet. This script contains mainnet token, router, pool, and feed addresses. Use the configured Foundry account and `l1` RPC alias. Do not put a private key or credential-bearing RPC URL on the command line.
3. After reviewing the simulation, broadcast that standalone deployment and verify the factory and implementation. Do not use `01-l1 --force`: it replaces the core version contracts.
4. Run complete USDC, USDT, and ETH quote simulations against the new factory and the production executor. Use the production RPC and an ETH-capable recipient. Confirm the output and relayer tip, with batching enabled and disabled.
5. Replace only the factory parameter. With existing base inputs, `--force` permits replacement without re-supplying the node URL, rollup pin, or fee-juice amount. `--plan` does not write:

```sh
./deploy/deploy seed --deployment-env prod --version v2 \
  --swap-escrow-factory "$SWAP_FACTORY" --force --plan
./deploy/deploy seed --deployment-env prod --version v2 \
  --swap-escrow-factory "$SWAP_FACTORY" --force
```

6. Preview publication, then publish. Use the release SHA that the deployment and consumers agree on. Supply the existing verified refund VK hashes through the supported flags if they are not built locally; do not substitute other circuit artifacts.

```sh
./deploy/deploy --deployment-env prod --version v2 \
  --only 05-manifest --git-sha "$RELEASE_SHA" --plan
./deploy/deploy --deployment-env prod --version v2 \
  --only 05-manifest --git-sha "$RELEASE_SHA"
```

7. Check the served manifest, reload the wallet to clear its cached tuple, and repeat the three quote checks. The deploy operator owns these checks during the release window. If quotes fail, capture the underlying RPC error and stop the rollout. Do not bypass the compatibility check or lower slippage limits.

Existing withdrawal escrows remain bound to their original factory and arguments. Do not rewrite their records or assume that changing the manifest migrates them. Preserve the old deployment information for their execution and recovery.
