# Etherplan 0.0.4-beta local stress test

Tested on 2026-09-27 with Node 24.16.0, Etherplan 0.0.4-beta, Aztec 5.2.0's disposable L1 chain 31337, and rebuilt registration artifacts. Evidence, plans, apply reports, and the scenario runners are in `.context/etherplan-live-004/` in this workspace. The historical [0.0.3-beta report](etherplan-003-live-stress.md) explains the earlier account-factory replay failure.

After the test, each release's ignored `.etherplan/` directory was moved into
`.context/etherplan-live-004/state-snapshots/` so a later local network starts
without trial state from this chain.

## Workspace inputs and releases

All five release specs now declare their inputs, including chain ID, salts, external addresses and code hashes, fees, and owner values. `main.local.ethpvars` supplies the local values, and `--workspace local` isolates each release's state and journal. The helper forwards repeatable `--var` and `--var-file` inputs to every phase. A separate `staging` workspace with a variable file and salt override compiled and planned a distinct executor address without using the local state.

A focused two-workspace fixture also applied the **same** `main.ethp` twice on
one disposable Anvil chain. Its resource constructor argument used a ternary
to select the owner, and another resource used `enabled` to select whether a
canary existed. Workspace `alpha` compiled and deployed one contract;
`beta` compiled and deployed two with different addresses. Both verified
again after both applies, and `output` kept the addresses separate. Changing
the HCL after a saved repeat plan stopped apply with `stale-spec`. The fixture
is in `.context/etherplan-live-004/workspace-conditional/`. The five release
specs currently share a fixed resource graph; target-specific conditional
resources can be added when those targets are defined.

`etherplan output --id` was checked for one contract in each of the five
release roots. Each returned address matched its workspace state. The
baseline runner also used these outputs to pass live addresses between
releases. `output` reads saved state; the separate `verify` runs checked chain
state.

On a fresh chain, the core release applied eleven contracts and verified them. A test-only Etherplan `initializePortal` call then bound the Portal to a field-valid L2 address absent from the Aztec contract registry. L1 operations applied one contract; stealth deposit applied two contracts and an owner call; name registration applied six contracts and three owner calls; resolver applied four contracts. Every release verified and its repeat plan contained only `reuse` actions. The `run_etherplan` helper drove the four later releases with live `--var` overrides for dependencies deployed on this chain.

The name-registration apply used `pinned_runtime` only for `OxideAccountFactory`. It recorded a `pinned-runtime` creation proof and verified the constructor-created implementation. With the rebuilt initcode hash `0x576d27072804fdd31a2a557a9a395d5a3667fa0a87f3ef51f981f21aef9e63a5`, original salt `0xb82e92776fe592b71a1bfabaa6ffc666e36076de97c7bf6c07e94c33dc213131`, and bundled CREATE2 factory, the predicted parent was `0x9f11bbf98fa8bb86db2591d688483a30682a3939` and its nonce-1 child was `0x8e75ce2341097104502cabcc6941517c46f79aab`. Their runtime hashes were `0xf125ccfcf7dda366a501d7bf190a8ad58a257bf57d3f50590fe2468c8445aea5` and `0xd870e242f1cdc45fcd2e97d1bae3e2942b228b27f2c126c292d6c4b4f477a21f`. These pins were measured from the exact build on an isolated Anvil chain before the fresh release apply, then checked by Etherplan during apply and verify.

## Scenario results

| Scenario | 0.0.4-beta result |
| --- | --- |
| Owner or rate variable | New Portal and withdrawal executor planned. The rate variant applied two transactions, verified, and repeated as reuse. |
| Underlying address with matching live code hash | New FPC funder, Portal, and executor planned. All three applied, verified, and repeated as reuse. |
| Wrong underlying code hash, Portal salt only, or CertManager salt only | Conflict propagated through dependent resources. |
| Relink a valid Frozen Notes verifier library | New verifier, Portal, and executor planned. Missing library failed offline validation. |
| Reorder ABI entries; change ABI type against compiler metadata | Reorder reused all resources; incompatible ABI failed validation. |
| Wrong chain ID, Portal rollup getter, missing or unknown variable | Rejected at plan or validation, or marked the affected resources conflict. |
| Change variable or salt after a saved plan | Apply stopped with `stale-spec` before signing. A comment-only change kept the same compiled spec and applied with zero signed transactions. |
| Change live Portal code after a reuse plan | Fresh plan conflicted; saved-plan apply stopped with `drift`. The original local code was restored. |
| Change L2 binding after Portal initialization | A postcondition on `$l2Portal` conflicted; a weaker `$initialized`-only postcondition reused the old binding. A new Portal plus old L2 address planned a new initialization call. |
| Restore original inputs after rate and token generations | Old FPC funder was unverified and old Portal and executor conflicted against state for the newer generation. |
| L1 operations: salt change, ABI reorder, canary | Salt conflicted, ABI reorder reused; canary applied once, verified, and reused. Wrong chain ID and a state file from another genesis were rejected. |
| Stealth: fee, Portal checks, factory salt, second generation | Existing fee change conflicted at the occupied blessing slot; wrong Portal hash or initialized check blocked planning; salt change conflicted. A new factory, implementation, and blessing applied three transactions, verified, and reused. |
| Name registration: fee, domain owner, pins, controller v2 | Active fee or domain changes produced new contracts but conflicted at existing pointers or blessing. Wrong parent hash conflicted; wrong child hash left the factory unverified. A separate controller v2 applied once, verified, and reused without changing the active pointer. |
| Resolver: owner, registry pointer, salt, libraries | Wrong owner/pointer or salt conflicted; missing link failed validation. Relinking a valid library applied a new verifier and Resolver, verified, and reused. |

The test-only Portal initialization demonstrates the existing L1 boundary: Etherplan verified an L1 call but could not establish that the L2 token existed. The production flow still requires independent L2 deployment and receipt checks. The local tests do not exercise AWS state, KMS signing, production finality, or application-level SIPA sweeps and resolver proofs.
