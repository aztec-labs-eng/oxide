# Local resolver contract deployment

The [resolver Etherplan spec](../etherplan/resolver/main.ethp) follows the [name-registration release](name-registration-deployment.md). It attaches the existing NameRegistry and SIPAFactory, deploys the pinned verifier's `RelationsLib` and `ZKTranscriptLib`, links and deploys `HonkVerifier`, then deploys `Resolver` with those two existing contracts and that verifier. It makes **no owner call**. Setting `NameRegistry.resolver` is the later service cutover, after the gateway URL and proof path are ready.

## Review the pin and local inputs

The proof generator must use the same [pinned circuit](../noir-projects/resolver_circuit/pinned/resolver_circuit.json) and [verification key](../noir-projects/resolver_circuit/pinned/vk) as [PinnedResolverVerifier.sol](../l1-contracts/src/pinned/PinnedResolverVerifier.sol). `resolver-proof` pins `@aztec/bb.js` 5.0.0. After installing the Yarn workspace dependencies, check the pin with:

```sh
bash noir-projects/resolver_circuit/repin.sh --check
```

For a partial POC checkout without that Yarn installation, install the same Barretenberg package into ignored local state and point the checker at it:

```sh
npm install --prefix .context/resolver-pin-tools --no-package-lock --ignore-scripts --no-audit --no-fund @aztec/bb.js@5.0.0
OXIDE_RESOLVER_BB_DIR="$PWD/.context/resolver-pin-tools/node_modules/@aztec/bb.js" \
  bash noir-projects/resolver_circuit/repin.sh --check
```

The checker recomputes the verification key from the pinned circuit bytecode and regenerates the Solidity verifier from that key. It rejects a Barretenberg version different from `resolver-proof`'s declared version. A changed key requires a new verifier and Resolver; do not silently repin an existing release.

The checked-in local spec targets chain 31337 and the 2026-09-26 name-registration rehearsal: NameRegistry `0xe5982aca67a0ceeb0a0fd41754a96288f7402bf3`, SIPAFactory `0x8839995498563ec0b21c98c345034e927aa1594f`, owner `0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266`. Verify those addresses and exact code hashes against the running chain. The spec checks the registry's owner, metadata registry, and registration controller pointers, the factory owner, and all three Resolver constructor getters. It does not require the registry's resolver pointer to be zero, so a repeat verification remains valid after cutover. The two verifier libraries are distinct from the core refund-verifier libraries.

## Build, plan, and apply

```sh
corepack yarn deploy:build
corepack yarn deploy setup_l1_dependencies
corepack yarn deploy build_l1_stealth_deposit_contracts
corepack yarn deploy build_l1_name_registration_contracts
corepack yarn deploy build_l1_resolver_contracts
(cd etherplan/resolver && node ../../node_modules/etherplan/dist/cli.js validate --workspace local)

export ETH_RPC_URL=http://localhost:8545
export ETHERPLAN_DEPLOYERS=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_OWNER=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_MAX_SPEND_WEI=10000000000000000000
corepack yarn deploy run_etherplan plan etherplan/resolver local
corepack yarn deploy run_etherplan apply etherplan/resolver local
corepack yarn deploy run_etherplan verify etherplan/resolver local
```

Load `DEPLOYER_PRIVATE_KEY` in the operator environment for apply. Review the predicted four contract addresses, the two library links, and the zero owner calls before applying. Keep the Etherplan state and journal for the running network; a restarted local network has a new genesis. A repeat plan should reuse all six contract resources and show no calls.

## Operator record and proof rehearsal

Each registered user's `UserRecord.resolverOperator` points to an address that must call `AccountMetadataRegistry.setResolverOperator` itself. Its record holds a valid secp256k1 public key, nonzero L2 address, Portal, and a reachable CCIP HTTP URL such as `https://gateway.example/{sender}/{data}.json`. The gateway's private key must derive the same public key. Check that the user's rollup version equals the operator Portal's version and that the SIPAFactory has a Deposit implementation blessed for that Portal. Operator records can be updated by the operator; the registry pointer should be set only after the gateway can serve proofs for existing names.

The disposable 2026-09-26 local chain has the four contracts at:

| Contract | Address |
| --- | --- |
| `RelationsLib` | `0x539af7df3ca45137e70277115ee0ccdce9355e96` |
| `ZKTranscriptLib` | `0xc651fcf9bddeb68ee2d8e36d04ed9f8a4848cb58` |
| `HonkVerifier` | `0xb9aadf016c61f8ef7c8189f61df38bf3fd6608f1` |
| `Resolver` | `0x3fa81b5153db88926fd4e76caee444c22fdaa468` |

Etherplan apply and verify succeeded; the repeat plan reused all six resources. The registered test account points at operator `0x70997970C51812dc3A010C7d01b50e0d17dc79C8`. That account set a **local-only** operator record in transaction `0x30fb8af470e39ffd9eeec51abe74d0e17aaa15703422e52e02c5fe50fd8cda44`, with test scalar 1's public key and a temporary `127.0.0.1` URL. A local harness generated a 12-input, 9,152-byte proof using the pinned circuit and key. The deployed verifier and `resolveWithProof` accepted it and returned predicted SIPA `0x07e9FD2Dc5078cC8dF52De4D0F383Ea13Dc58d6E`. The harness decoded `OffchainLookup`, served the response over HTTP, and completed viem's automatic CCIP read. Altering one public input or supplying a different expected SIPA failed. Results and the harness are in ignored `.context/resolver-rehearsal-result.json` and `.context/resolver-pin-tools/rehearsal.mjs`.

`NameRegistry.resolver` is still zero. The temporary URL has no running service after the rehearsal. Before a lasting cutover, deploy the gateway and watcher, update the operator record with their real URL and key, repeat the proof and CCIP checks through that service, then have the NameRegistry owner call `updateResolver` and verify the getter. The watcher additionally needs the L2 Broadcaster, funded broadcasting account, and `OperationExecutor` for the funded-deposit path. Those runtime and infrastructure components are outside this contract spec.

The proposed runtime stack and cutover sequence are in [resolver infrastructure design](resolver-infrastructure-design.md).
