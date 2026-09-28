# Etherplan change scenarios on the local Oxide deployment

The [0.0.4-beta live retest](etherplan-004-live-stress.md) covers the same scenario matrix with variable overrides and the new account-factory proof. The [0.0.3-beta live HCL retest](etherplan-003-live-stress.md) covers the core
scenarios below and adds applies and mutation cases for L1 operations, stealth
deposit, name registration, and resolver. The following results are the
2026-09-26 historical 0.0.2-beta exercise.

Tested on 2026-09-26 with Etherplan `0.0.2-beta`, Aztec 5.2.0 local network, and the ten-contract core L1 graph. A fresh baseline was deployed and verified. Sixteen scenario specs were validated and planned against that saved state. Two replacement plans were also applied and verified: a cap-rate change, then a change of the L1 underlying ERC20. Temporary Anvil code changes were wrapped in snapshots and reverted. Plans, results and receipts are under `.context/stress/` in this workspace.

**Assessment:** Etherplan reacted predictably to declared L1 changes and rejected mismatched artifacts, code, chain state, and saved plans. Etherplan alone does not establish L2 deployment or correct cross-chain binding. The operator verifies the live L2 token and its deployment, then calls `OxidePortal.initialize` separately. Old Portal contracts remain live after a replacement and need an explicit operational migration.

The binding-call rows below came from test-only specs that added an Etherplan `initializePortal` resource. The checked-in deployment spec contains only L1 contracts and externals; it does not manage initialization.

| One-line scenario | Observed result |
| --- | --- |
| No inputs change. | All existing L1 resources were `reuse`; no transaction was planned. |
| Change the Portal owner. | New Portal and `PlainWithdrawalExecutor` were planned; CertManager and all verifiers were reused. |
| Change the Portal rate cap. | Exactly the new Portal and executor were planned, applied, verified, and then reused on a repeat plan. |
| Change the L1 underlying token address. | A new Portal and executor were planned, applied, verified, and then reused; the prior Portals remained deployed. |
| Give the external token the wrong code hash. | Planning reported `conflict` for the token and its dependents and exited nonzero. |
| Change only the Portal CREATE2 salt. | Planning reported `conflict`; it did not silently create an identical Portal at another address. |
| Change only the CertManager salt. | CertManager, NitroValidator, Portal, and executor conflicted through their dependency chain. |
| Point one verifier at a different, valid `RelationsLib`. | Etherplan accepted the link and planned a new verifier, Portal, and executor; it cannot judge the semantic choice of library. |
| Omit a required library link. | Offline validation rejected the spec. |
| Reorder equivalent top-level ABI entries. | Validation passed and the plan stayed all `reuse`, with no artifact drift. |
| Change an ABI parameter type without matching compiler metadata. | Offline validation rejected the artifact. |
| Change the declared chain ID or use saved state from another local genesis. | Planning rejected the chain mismatch. |
| Change the expected Portal rollup getter. | Planning reported a Portal conflict and blocked the executor. |
| Change the spec after saving a plan. | `apply --plan` stopped with `stale-spec` before any transaction. |
| Change live token or Portal bytecode after saving a plan. | A fresh plan conflicted; saved-plan apply stopped with `drift`. |
| Name an L2 address that was never deployed on the new Aztec chain. | Etherplan **applied and verified** the Portal `initialize` call; Aztec `getContract` returned `null` for that address. |
| Pair a new Portal or underlying token with the old L2 address. | Etherplan planned the new L1 contracts **and** an `initialize` call with that old L2 address. |
| Change the L2 address after a Portal was initialized. | Planning reported `conflict`; the call's allowed-before value was zero and the Portal already held the previous address. |

During the stress exercise, a temporary generator was also tested against stale Portal pins, absent L2 contracts, and wrong deployment receipts. It was removed to keep the Etherplan JSON as the single editable L1 source. Those experiments do not add L2 checks to Etherplan. The [deployment runbook](deployment-pipeline.md) makes live L2 and receipt verification an explicit operator step before the owner calls `initialize`.

For a **new Portal**, review its predicted address, deploy and verify an `OxideToken` constructed with that Portal, then have the owner call `initialize` directly. For a **new L1 underlying token**, also verify the external token address/code hash and expect a new Portal, executor, and L2 token binding. For a **new L2 token** after an existing Portal is initialized, the current one-time `initialize` cannot be changed: deploy a new Portal and perform a fresh binding. In every replacement, update clients and operators deliberately; Etherplan leaves the earlier contracts on chain.

This is a local change exercise, not a mainnet qualification. It does not cover AWS KMS signing, production finality, fee-market stress, concurrent signers, or the outstanding Noir SHA-256 constraint warning.
