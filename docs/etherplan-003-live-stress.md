# Etherplan 0.0.3-beta live local stress test

Tested on 2026-09-27 with Node 24.16.0, Etherplan 0.0.3-beta, Aztec 5.2.0's
local L1 chain 31337, and the current compiled Solidity artifacts. All writes
were on disposable local chains. Saved plans, CLI output, and transaction
receipts are in `.context/etherplan-live-003/` in this workspace. The test
runner used the first funded local Anvil account; no signer key was put in a
spec or variables file.

The checked-in `.ethp` files keep addresses and code hashes from the earlier
local rehearsal. For this run, temporary copies beside each spec pinned the
core Portal, SIPA factory, NameRegistry, and registry pointers observed on the
new chain. They used matching temporary `.ethpvars` files and separate local
state files. The checked-in spec inputs were not edited for these tests.

## Core L1 release

The HCL baseline planned eleven deployments, applied eleven transactions,
verified, and then replanned all thirteen resources as `reuse`.

| Mutation | Live result |
| --- | --- |
| No change | All eleven contracts and two externals reused. |
| Owner or rate variable | New Portal and withdrawal executor planned. The rate variant applied two transactions, verified, then reused both. |
| Underlying token address, with matching live code hash | New FPC funder, Portal, and executor planned. All three applied, verified, then reused. |
| Wrong token code hash | Token and dependent contracts conflicted. |
| Portal or CertManager salt only | Conflict, propagated to dependent contracts. |
| Point the Frozen Notes verifier link at the other valid `RelationsLib` | New verifier, Portal, and executor planned. Etherplan cannot judge whether the library choice is semantically right. |
| Omit a required library link | Offline validation rejected the verifier. |
| Reorder executor artifact ABI entries | Validation passed and the plan stayed all reuse. |
| Change an ABI type without matching compiler metadata | Offline validation rejected the artifact. |
| Wrong chain ID or Portal rollup getter | Planning stopped on chain mismatch or reported a Portal conflict. |
| Missing or unused `.ethpvars` value | Offline validation rejected the variables file. |
| Change `.ethp` or `.ethpvars` after saving a plan | Apply stopped with `stale-spec`, signed zero transactions, and left the deployer nonce unchanged. |
| Add only a comment to `.ethpvars` after saving a plan | Apply accepted the unchanged compiled spec and signed zero transactions. |
| Change live Portal or underlying-token code after saving a reuse plan | A fresh plan conflicted; saved-plan apply stopped with `drift` before signing. Original code was restored after each test. |

A test-only `initializePortal` call applied and verified even though its L2
address did not identify a deployed Aztec contract. The valid field address
`0x…1234` returned `null` from `aztec_getContract`. An earlier test with
`0xabab…abab` also passed Etherplan's L1 check, while Aztec rejected that
address as outside its field modulus. These are L1-only outcomes: the operator
must establish the L2 deployment and Portal binding before initialization.

On a second fresh local chain, a test-only initialization spec paired that
same absent L2 address with either a new Portal (changed rate) or a new
underlying token. Etherplan planned the new L1 contracts **and** the owner
initialization call in both cases. Once the original Portal was initialized,
changing the L2 variable produced a `conflict` **when the call's postcondition
checked `$l2Portal` against that variable**. A weaker postcondition checking
only `$initialized == true` planned all reuse after the variable changed.
The postcondition must check the actual binding, not just the initialized
flag. These test-only initialization calls are absent from the checked-in
core spec.

Changing the core inputs back after applying the rate and token variants did
not produce a rollback plan. The old funder was `unverified`; the old Portal
and executor conflicted because the current local state recorded a different
creation identity. The old contracts still had code on chain. Treat each
replacement as a new generation and retain its own reviewed evidence.

## Other release roots

| Root | Baseline apply and repeat | Mutations tested against the live chain |
| --- | --- | --- |
| L1 operations | One executor deployed and verified; repeat reused it. A second canary executor deployed with its own ID and salt, verified, and then reused. | Changing only the original salt conflicted. Reordering its artifact ABI reused it. Wrong chain ID and another chain's state were rejected. |
| Stealth deposit | Factory and DepositSIPA deployed, then the owner blessed the implementation: three transactions, verified, repeat reused all. A second factory and DepositSIPA with a 300,000-unit fee were deployed and blessed in three more transactions, verified, then reused. | Changing the existing fee planned a new DepositSIPA but conflicted on the already occupied blessing slot. Wrong Portal code hash or `$initialized` expectation blocked it. Changing only the factory salt conflicted. |
| Name registration | With a test-only attachment of the existing account factory, five contracts and three owner calls applied, verified, and then reused. A new controller with a 600,000-unit registration fee deployed and verified in one transaction; the registry pointer stayed on the original controller. | Changing the active registration fee planned a new controller but conflicted on the nonzero registry pointer and blessing dependency. Changing the SIPA fee conflicted on its occupied blessing slot. Changing the domain owner planned a new registry generation and dependents, but blessing still conflicted. Wrong factory or account-factory hash blocked dependents. |
| Resolver | Two libraries, linked verifier, and Resolver deployed in four transactions, verified, and then reused. Relinking the verifier's `RelationsLib` slot to the transcript library planned and applied a new verifier and Resolver, both verified and then reused. | Wrong attached registry owner or pointer conflicted. Changing only the Resolver salt conflicted. Omitting a library link failed offline validation. The relinked verifier's cryptographic correctness was not tested. |

The positive mutations deployed additional generations; they did not update
clients, the NameRegistry's active controller, or application-level L2 state.

## Account-factory postcondition and recovery limit

The first name-registration apply stopped after its account-factory CREATE2
transaction succeeded. The checked-in expected runtime code hash
`0x5206…d2864` did not match this build's observed hash `0xf125…5aea5` at
the original salt. This factory deploys its account implementation in its
constructor, so its runtime hash depends on the resulting implementation
address. A different salt produced a different observed hash, `0x68dd…fc9e`.

Updating the test spec to the observed hash left the first deployment
`unverified`: the failed journal record did not supply a verified creation
proof. `etherplan import --creation-tx` also stopped because creation
simulation at the receipt block returned `RPC request failed`. A second
factory deployment with a fresh salt hit the same postcondition, with a
different address-dependent runtime hash.

The replay evidence in `.context/etherplan-live-003/account-factory-replay.json`
narrows down the failure. For both transactions, Etherplan's CREATE2 probe
reverted at the receipt block. Running the same probe against the immediately
preceding block returned a runtime hash exactly matching the live factory.
The child implementation had no code before the transaction and had code at
the receipt block. This strongly suggests the receipt-block replay collides
with the child contract the factory constructor already created. Etherplan's
0.0.3-beta creation proof needs a pre-transaction replay or another way to
handle constructors that create contracts; simply changing the pinned hash
does not supply that proof.

To exercise the remaining release, a **test-only** spec declared the already
deployed account factory as an existing contract at its observed address and
code hash. Etherplan checked its live runtime and the rest of the release
completed. This attachment does not prove the factory's creation provenance;
review that separately before using the approach outside a disposable local
test. The current checked-in account-factory pin must be recomputed and
reviewed alongside the other live addresses before a new clean deployment.

The tests cover Etherplan's local plan, apply, verification, and conflict
behavior. They do not exercise a valid L2 token binding, SIPA sweep, name
registration transaction, resolver proof, AWS backend, or production finality.
