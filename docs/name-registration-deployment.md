# Local name registration deployment

The [Etherplan spec](../etherplan/name-registration/main.ethp)
deploys the name registry, metadata registry, name portal, account factory,
registration controller, and registration SIPA implementation. It then sets
the registry's two required pointers and blesses the registration SIPA under
the existing factory. It does not set a resolver. The spec has its own
Etherplan state and journal, separate from the core and stealth-deposit releases.

The controller requires a `NamePortal` address, so the contract is deployed now.
A registration sends an L2 name notification only when its
`namePortalRecipient` is nonzero. The registration SIPA settles directly in
the supplied token on local chain 31337; on Ethereum mainnet it swaps USDC or
USDT to DAI. The controller's `FEE_TOKEN` and Portal's `UNDERLYING` must both
equal that settled token.

## Review the local inputs

Deploy and initialize the [core Portal](deployment-pipeline.md), then deploy
the [stealth-deposit release](stealth-deposit-deployment.md). The factory from
that release is attached as an existing contract in this spec because
Etherplan's owner call must target a contract resource. It is never deployed a
second time. The spec checks its code hash and owner; the Portal, token, and
Aztec registry are verified externals. If the core or stealth deployment was
rebuilt, update the actual addresses and code hashes before planning. A fresh
local genesis can reuse `namestack_id` only after those inputs have been reviewed.

The checked-in addresses and code hashes were verified against the 2026-09-26
local Aztec 5.2.0 rehearsal. Check them again after a fresh build or network
reset. The three name-stack specs use the same `namestack_id` mixer to derive
their CREATE2 salts; the local overlay uses `ns-local-001`. The local
registration minimum is 750,000,
registration fee 500,000, and SIPA deposit fee 250,000, all in raw underlying
token units. A 1,250,000-unit registration therefore leaves 750,000 units for
the Portal, pays 250,000 to the allowlisted beneficiary, and pays 250,000 to
the transaction caller as the SIPA relayer. The Portal may separately deduct
its configured FPC funding cut from the credited L2 amount.

This first release follows the active production registration path: a funded
SIPA clone is swept by a caller or relayer. `RegistrationRouter` and
`UpdateMetadataSIPA` remain copied Solidity sources, but are outside this
build and deployment spec. The published production `v6` manifest has no
router or metadata-update implementation address, and the live factory's
metadata-update slot is empty.

The example uses the first funded local account for registry owner, domain
owner, and initial beneficiary. With a nonzero domain owner, every name claim
needs its EIP-712 `NameClaim` signature. Changing that address after
deployment uses the owner's `updateDomainOwner` call; it is not part of this
initial Etherplan spec. `REGISTRATION_FEE` must be at least the SIPA deposit
fee. Choose the registration minimum so the post-fee deposit also exceeds the
Portal's FPC funding cut and respects its amount cap.

Before planning, compare the spec with live `cast codehash` results, the core
and stealth Etherplan plans, and the following getters:

```sh
cast call "$PORTAL" 'UNDERLYING()(address)' --rpc-url "$ETH_RPC_URL"
cast call "$PORTAL" 'ROLLUP_VERSION()(uint256)' --rpc-url "$ETH_RPC_URL"
cast call "$PORTAL" 'INBOX()(address)' --rpc-url "$ETH_RPC_URL"
cast call "$PORTAL" '$initialized()(bool)' --rpc-url "$ETH_RPC_URL"
cast call "$SIPA_FACTORY" 'owner()(address)' --rpc-url "$ETH_RPC_URL"
cast call "$AZTEC_REGISTRY" 'getRollup(uint256)(address)' "$ROLLUP_VERSION" --rpc-url "$ETH_RPC_URL"
cast call "$REGISTRATION_CONTROLLER" 'beneficiaries(uint256)(address)' 0 --rpc-url "$ETH_RPC_URL"
```

The last getter applies only after deployment. Etherplan checks
`nextBeneficiaryId() == 1` but cannot express a parameterized constructor
getter in its `checks` object; check beneficiary slot zero and
`isBeneficiary(initialBeneficiary)` separately after apply. Check that the
account factory's `implementation()` points to deployed `OxideAccount` code.
The account factory creates its implementation in its constructor. The spec
uses `creation_proof_mode = "pinned_runtime"` for this contract only.
The local overlay pins both the factory runtime and the implementation runtime,
with `create_nonce = 1` and the `implementation()` address getter. Both local
pins were recomputed with the `ns-local-001` mixer in a disposable Anvil chain;
the old explicit-salt pins matched the previous local overlay before replacement.
The [v0.0.4-beta stress test](etherplan-004-live-stress.md) applied
and verified the full release with a recorded `pinned-runtime` creation proof.
Recompute both runtime pins whenever the build, constructor inputs, CREATE2
factory, or `namestack_id` changes. The staged name-stack workflow computes
them during provision; only manual runs need hand-set values. Pass the same values for
`namestack_id`, `accountFactoryCodeHash`, and
`accountImplementationCodeHash` to plan, apply, and verify; a saved plan with
different inputs is rejected. A deployment signed before these pins were in
its plan cannot be retroactively assigned this proof.
For name notification, check that the rollup returned by the Aztec registry
has `getInbox()` equal to the Portal's `INBOX()`.

## Build and validate

Use Node 24 and the L1 dependency setup from the core release:

```sh
corepack yarn install --immutable
corepack yarn deploy:build
corepack yarn deploy setup_l1_dependencies
corepack yarn deploy build_l1_stealth_deposit_contracts
corepack yarn deploy build_l1_name_registration_contracts
(cd etherplan/name-registration && node ../../node_modules/etherplan/dist/cli.js validate --workspace local)
(cd etherplan/name-registration && node ../../node_modules/etherplan/dist/cli.js graph --workspace local)
```

The registration build writes to `dist/l1_name_registration/artifacts/`. The
spec also reads `SIPAFactory.json` from `dist/l1_stealth_deposit/artifacts/`.

## Plan, apply, verify

Review the predicted addresses, external checks, six deploys, and three owner
calls in the plan before signing it. In particular, the owner calls must set
`accountMetadataRegistry`, then `registrationController`, then bless the
registration SIPA. The one-shot blessing occupies `(Portal, Registration)` in
the factory.

```sh
export ETH_RPC_URL=http://localhost:8545
export ETHERPLAN_DEPLOYERS=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_OWNER=0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
export ETHERPLAN_MAX_SPEND_WEI=10000000000000000000
corepack yarn deploy run_etherplan plan etherplan/name-registration local
corepack yarn deploy run_etherplan apply etherplan/name-registration local
corepack yarn deploy run_etherplan verify etherplan/name-registration local
```

Load `DEPLOYER_PRIVATE_KEY` and `OWNER_PRIVATE_KEY` from the operator's secret
environment for apply. Keep the workspace's state and journal next to the spec for a
running network. A repeat plan should reuse every contract and show no owner
calls. A changed registration implementation or fee cannot replace a blessed
slot; use a new factory generation and coordinate client clone addresses before
migration.

## Registration transaction rehearsal

Etherplan verifies deployments and owner setup, but a functional registration
needs a live Portal/Inbox plus EntryPoint 0.8 code at
`0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108`. A local Anvil or Foundry
fixture can etch the canonical EntryPoint runtime there. The controller calls
`handleOps` to install the account's first R1 key. A chain without that code
cannot complete first-key registration.

For a full rehearsal, use a counterfactual account from `OxideAccountFactory`
and a predicted registration SIPA address. Sign the account's ERC-1271 consent over
`keccak256(abi.encode(recordData, chainId, metadataRegistry, sipa))` with its
bootstrap key, following the account's EIP-712 `PersonalSign` wrapper. Have
the domain owner sign `NameClaim(nameHash, userAddress, nonce, deadline)` for
the registry's EIP-712 domain. Sign the EntryPoint's user-operation hash with
the bootstrap key for the initial R1 install. Use empty signed terms to apply
the default fee and minimum, or test a separate signed-terms case. Deploy the
SIPA clone through the factory, transfer the underlying token to it, and call
`sweep` with the committed intent and proofs. The sweep caller passes a relayer
address, which receives the SIPA deposit fee.

Check a successful transaction for the name owner and reverse name, the
metadata record, a consumed domain nonce, one installed R1 key, beneficiary
and caller token balances, the Portal `Deposit` event, and an empty SIPA
balance. Then check a below-minimum amount and an invalid or reused domain
signature revert without claiming the name. For an L2 notification case, use a
nonzero name recipient and check the `NameNotified` event and Inbox message.
Keep those transaction results separate from Etherplan's deployment report.

## Observed local rehearsal — 2026-09-26

On a fresh Aztec 5.2.0 local network (L1 chain 31337), the core Portal at
`0x9a5746647aaacee405bd8badfa0f7f3f05c20b30` was deployed and
initialized against the proven L2 Oxide token at
`0x0d7c8a1c88dc0cd3eb94b919a8d3eeaa301865de04c94827ea7da95fb01a985a`.
The stealth-deposit and name-registration Etherplan applies and verifies
passed. Both repeat plans reported no deploys or calls. The registration
apply first stopped after the account factory transaction because its
constructor-created implementation prevented Etherplan from proving an
immutable runtime value. Adding the observed account factory code hash to
the spec let the recovery plan reuse that deployment and complete the release.

The local rehearsal installed the live Ethereum EntryPoint 0.8 runtime at its
canonical address using Anvil's `anvil_setCode`; its runtime code hash was
`0x44e632a24c6f2600cbd5b5b8b4c2d372359112c8b5774297f5fd0a9e64f11f86`.
That fixture affects only the disposable local chain. With the funded first
account as domain owner, a separate bootstrap key signed the account's ERC-1271
consent and the EntryPoint user operation. The domain owner signed the EIP-712
name claim. The SIPA clone was funded with 1,250,000 raw underlying units and
swept directly, without a router.

| Check | Observed result |
| --- | --- |
| Below-minimum sweep | Reverted in `0xbbc2220953c7f46c0012cca06288e4d97dabeeac418aa2f5a902772943222a9b`. |
| Wrong domain-owner signature | Reverted in `0xcfadf36d4c9d8ed0ca0b7836210af27a58bca2c3a05b41110043cd84cefd993f`; domain nonce 2 remained unused. |
| Valid signed sweep | Succeeded in `0x9d055e978bc926e9b71602f2e436395d9c508e886e5ed0a7ee02be55dd36c842`. |
| Name and metadata | Name owner and reverse name point to the predicted account `0x30d41e7f80ccb6bc00ec79a1d5d0bc75558713ea`; the stored record has the chosen L2 address, rollup version, K1 point, and resolver operator. Domain nonce 2 is consumed. |
| Initial R1 key | `authKeyCount()` is 1 after the EntryPoint call. |
| Token routing | Transfer logs show 250,000 to the beneficiary, 250,000 to the relayer, and 750,000 to the Portal. The Portal sends its configured one-unit FPC cut to the Funder, leaving a Portal balance increase of 749,999. The SIPA balance is zero. |
| L2 notification | `NameNotified` emitted key `0x005c15427405f53237f9ecaa3f29c29ddb2bc4cd0fd179934e1d3545963c3770`, index 7170, and the transaction emitted an Aztec Inbox log. L2 message consumption was not part of this rehearsal. |

The ignored `.context/registration-rehearsal.mjs` script and
`.context/registration-rehearsal-result.json` hold the exact local inputs and
assertions. They are local trial artifacts; a fresh network requires reviewing
the plan addresses, token balances, and EntryPoint fixture again.
