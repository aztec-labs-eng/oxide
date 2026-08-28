# L1 Contract Refactor and Withdraw-and-Execute

Status: Approved for implementation

Evidence baseline: committed `main` on 2026-08-28. This design excludes pending branches and uncommitted implementation work.

## Decision

Delete `Pool` and remove its authority over Portal escrow.

Implement full withdraw-and-execute after withdrawal batching and selector dispatch disappear. Do this before processor subsidies return.

The Portal will expose one `withdraw` function. It will transfer funds to the message-committed executor and call that executor atomically.

Normal withdrawals will no longer contain `processorTip`. The executor payload will define relayer compensation and action-specific fallback behavior.

The Aztec Outbox transport and Portal actor envelope will not change. The normal withdrawal content and L2 token withdrawal function will change.

Full withdraw-and-execute cannot keep the old withdrawal content. L1 must authenticate the executor and payload hash.

This design treats transport and actor routing as the fixed boundary. It does not treat the old content preimage as fixed.

This design supersedes the earlier CREATE2 proposal and the pinned executor-approach draft. The following Oxide choices control:

- The Portal function remains `withdraw`.
- The executor interface receives the asset and exact executor amount.
- The Portal retains the existing FPC funding cut.
- The first automated relayer supports the canonical plain executor.

The three refund circuits and refund public inputs will not change. Refunds will keep `processorTip` and pay it directly to the successful submitter.

A new permissionless `DepositGateway` will own deposit fee enforcement, input-token routes, and deposit subsidy calls. Each gateway will serve one Portal.

The existing `FirstProverProofSubmitter` will remain a proof wrapper. Portal will receive first-prover state and prover claims before deposit extraction.

The main downside is one cross-layer protocol pull request. It changes the withdrawal message, wallet flow, payload broadcast, relayer, and Portal together.

This larger hinge removes several temporary abstractions. The final system has no withdrawal batcher, Portal dispatcher, reward context, or Portal-specific relay wrapper.

## Why withdraw-and-execute lands mid-stack

Independent periphery and relayer changes should land before withdraw-and-execute. They do not need a new processor-tip abstraction.

Landing withdraw-and-execute too early keeps batching and opaque Portal dispatch around the new executor call. That combination increases failure and gas-accounting complexity.

The correct hinge follows these changes:

1. Remove exit batching while current subsidy remains.
2. Narrow Pool to one Portal and underlying token.
3. Move prover claims and first-prover state into Portal.
4. Extract a single-Portal `DepositGateway` from Pool.
5. Harden generic relayer components.
6. Remove withdrawal and refund subsidy.
7. Replace Portal dispatch with direct typed functions and delete Pool.
8. Implement withdraw-and-execute across L2 and L1.
9. Add plain withdrawal subsidy through its executor.

This order creates one clean protocol switch. It avoids a long-lived dual withdrawal format.

Only exit subsidy needs a temporary gap. Deposit and prover subsidies already have one typed purpose and will remain active.

Keeping exit subsidy through direct Portal calls would require a selector-aware wrapper or several temporary subsidy entrypoints.

The design rejects both choices. PR 10 removes the mixed policy, and PR 13 adds the permanent executor-specific policy.

### Why batching can go first

Current subsidy accounting can price one successful exit. It does not require several exits in one transaction.

Replace the Pool batch entrypoint with one `relayExit` call. Let Portal failures revert the complete transaction.

Call the existing subsidy quote with a fixed successful count of one. Do not add a replacement subsidy interface.

Keep the current frozen and non-frozen price schedules. Do not add selector classification.

This change removes batch state, catch behavior, and relayer selection logic. PR 10 later deletes the obsolete quote and its batch-shaped name.

## Current problems

The current `Pool` routes deposits, swaps tokens, batches exits, prices subsidies, tracks provers, and controls Portal releases.

Pool authenticates deposit callers through Account Registry and its latest Resolver. Deposit farm safety should not depend on that protocol identity.

The Portal holds user escrow. However, `OxidePortal.release` lets Pool transfer an arbitrary amount after only a caller check.

The Portal exposes `processWithdrawal(bytes)` for `Pool`. This function decodes selectors for one withdrawal and three refund families.

The selector dispatcher makes subsidy policy depend on opaque operation data. It also couples each new exit type to Pool, Portal, and relayer changes.

Withdrawal batching catches individual failures. This behavior complicates retries, gas measurement, transaction replacement, and executor atomicity.

The current Pool-to-Portal registration supports many Portals. Current deployment and product behavior need one Portal for one token and rollup version.

## Goals

- Make the Portal the only authority over Portal escrow.
- Delete `Pool` and every arbitrary Portal release function.
- Implement full withdraw-and-execute with an executor boundary.
- Remove normal withdrawal processor tips from Portal logic.
- Remove withdrawal and refund batching.
- Remove protocol-level operation selector matching.
- Remove Account Registry and Resolver from deposit authorization.
- Use one direct Portal function for each operation.
- Keep deposit policy outside Portal custody.
- Keep subsidies outside Portal custody.
- Let the generic relayer submit Ethereum calldata without Portal-specific transaction logic.
- Keep Account Registry and registration changes on an independent track.

## Non-goals

- Do not change the Aztec Rollup, Inbox, Outbox, or actor interfaces.
- Do not change the three refund circuits.
- Do not refactor `AccountRegistry`, SIPA derivation, registration, or name resolution.
- Do not add multiple underlying tokens to one Portal.
- Do not add a Portal upgrade authority.
- Do not require an ERC-4337 bundler for Portal operations.
- Do not ship protocol-specific DeFi executors in this refactor.

## Target architecture

```text
SIPA ──> DepositGateway ──> OxidePortal ──> L1 Inbox
            │                   │
            │                   ├──> committed withdrawal executor
            │                   ├──> refund recipient and submitter
            │                   └──> first prover
            │
            └──> DepositSubsidyManager

prover ──> FirstProverProofSubmitter ──> Rollup
                       │
                       └────────> OxidePortal first-prover state

relayer ──> OperationExecutor ──> OxidePortal.withdraw ──> PlainWithdrawalExecutor
   ▲               ▲                                             │
   │               └──────────── tip and subsidy ────────────────┘
   └────────────── current-call balance delta
```

The arrows show calls or value movement. They do not show ownership.

### Component responsibilities

| Component                            | Owns                                                                     | Trusts                                              | Must not own                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------ | --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `OxidePortal`                        | User escrow, replay state, freeze state, first-prover state, claim state | Aztec rollup, refund verifiers, active TEEs         | Deposit caller authentication, swap routes, action logic, processor subsidy prices, batching |
| `IWithdrawalExecutor` implementation | One withdrawal during one call                                           | Expected Portal caller and committed user payload   | Portal authority, unrelated Portal funds                                                     |
| `PlainWithdrawalExecutor`            | Immutable Portal and asset                                               | Expected Portal caller and committed payout payload | Portal policy, arbitrary target calls, owner controls                                        |
| `DepositGateway`                     | Immutable input routes and temporary deposit balances                    | Fixed Portal and swap adapters                      | Protocol identity checks, Portal escrow, exits, prover rewards                               |
| `FirstProverProofSubmitter`          | No protocol state                                                        | Fixed Portal and Rollup                             | Tokens, claim state, subsidies                                                               |
| Subsidy manager                      | Its subsidy budget and pricing configuration                             | One authorized gateway, Portal, or executor         | Portal escrow, arbitrary Portal calls                                                        |
| `OperationExecutor`                  | Payout received during its current call                                  | Payout token balance accounting                     | Portal-specific decoding, action logic, persistent funds                                     |

## Names and selectors

The Portal will expose these user-value operation names:

- `deposit`
- `withdraw`
- `refundFrozenNotes`
- `refundFrozenDeposit`
- `refundUnprocessedDeposit`
- `claimProverTips`

The Portal will not expose any `process*` operation. Internal functions will not use `_run*` names.

Internal functions will describe their action. Examples include `_validateWithdrawal`, `_consumeWithdrawalMessage`, and `_payRefund`.

Delete `processWithdrawal(bytes)`, `RewardContext`, `operationSelector`, policy-data structs, and `Decoder`.

Delete TypeScript selector tables that exist only for Pool dispatch or subsidy classification.

Standard Solidity ABI function selectors remain. The withdrawal content signature also keeps a four-byte domain selector.

These remaining selectors do not select policy. They only domain-separate hashes or dispatch normal ABI calls.

Subsidy code will use typed functions and authorized executor identities. It will not inspect calldata selectors.

## Withdrawal message and interfaces

### L2 withdrawal content

The L2 token will expose `withdraw_and_execute` with these conceptual arguments:

```noir
fn withdraw_and_execute(
    from: AztecAddress,
    executor: EthAddress,
    user_payload_hash: Field,
    amount: u128,
    prover_tip: u128,
    authwit_nonce: Field,
)
```

The withdrawal content hash will use this signature:

```text
withdrawAndExecute(address,bytes32,uint256,uint256,uint256)
  (executor, userPayloadHash, amount, proverTip, randomness)
```

`userPayloadHash` is `sha256_to_field(userPayload)`. The Portal will recompute it with `Hash.sha256ToField`.

The unchanged L2-to-L1 envelope binds the L2 Portal, L1 Portal, rollup version, chain identifier, and new content hash.

The `WITHDRAWAL_FINALIZED` TEE digest still binds the proven archive root, withdrawal identifier, and complete message hash.

The message has no asset field. One Portal still escrows one immutable asset.

The message has no relayer payload. The relayer chooses that payload, and the committed executor defines its meaning.

### Portal arguments

The Portal `withdraw` arguments will contain:

```solidity
struct WithdrawContent {
  address executor;
  bytes32 userPayloadHash;
  uint256 amount;
  uint256 proverTip;
  uint256 randomness;
}

struct WithdrawArgs {
  WithdrawContent content;
  bytes userPayload;
  bytes relayerPayload;
  // Existing epoch, checkpoint, Outbox proof, withdrawal ID, and TEE fields.
}
```

The external function name remains `withdraw`. The name describes the Portal operation and matches the direct refund names.

The L2 function uses `withdraw_and_execute` because it describes the user-facing action commitment.

### Executor interface

The Portal will call this interface after it transfers the exact executor amount:

```solidity
interface IWithdrawalExecutor {
  function execute(IERC20 asset, uint256 amount, bytes calldata userPayload, bytes calldata relayerPayload) external;
}
```

Passing `asset` and `amount` lets canonical executors isolate current funds from donations. These values need no extra L2 commitment.

The Portal derives both values from immutable Portal state and committed withdrawal data.

Canonical executors must require an expected Portal caller. A reusable executor can support an immutable constructor-defined Portal set.

Third-party executors define their own caller policy. A weak policy can harm only withdrawals that commit to that executor.

The Portal will require `executor != address(0)` and `executor.code.length > 0` before asset transfer.

The Portal will not approve arbitrary targets. The executor owns approvals and calls to external protocols.

The Portal will not cap executor gas. The outer transaction gas limit bounds total execution cost.

An executor with a non-reverting fallback must commit its inner-call gas floor in `userPayload`.

Without that floor, a caller can force fallback with low gas and consume a valid user intent.

## What `OperationExecutor` is

`OperationExecutor` is the existing generic paid-call wrapper. It is not a withdrawal executor and has no Portal-specific policy.

Its conceptual function remains:

```solidity
function execute(address target, bytes calldata data, IERC20 payoutToken, uint256 minPayout) external;
```

It performs these steps:

1. Record its payout-token balance.
2. Call `target` with `data`.
3. Measure its payout-token balance delta.
4. Require the delta to meet `minPayout`.
5. Transfer only that delta to `msg.sender`.

The hardened wrapper will use a re-entry guard and balance-delta accounting. Pre-existing donations cannot satisfy a relayer's minimum payout.

The wrapper does not make reverted transactions free. A private transaction service must drop them before inclusion.

This service is an economic dependency, not a Portal safety dependency. Self-relay and direct calls remain available without it.

For a plain withdrawal, `target` is the Portal and `data` calls `withdraw`.

The relayer payload names `OperationExecutor` as the tip recipient. The committed withdrawal executor pays the tip to that address.

After Portal execution returns, `OperationExecutor` checks its payout and pays the relayer.

The relayer submission service only needs target, calldata, payout token, minimum payout, and gas policy.

The service will keep the shared L1 submission batcher from `main`. Per-withdrawal jobs must not bypass nonce-safe cross-flow admission.

Operator admission and sanctions policy remain outside the protocol. A relayer can reject targets, executors, or decoded canonical recipients by local policy.

The first automated withdrawal integration will decode and relay only `PlainWithdrawalExecutor` payloads. It will build the canonical relayer payload for `OperationExecutor`.

Other executors remain usable through self-relay or generic calldata submission. Automated support for another executor requires an explicit relayer-payload codec.

Delete the proposed `PortalOperationExecutor`. It duplicates the generic wrapper and conflicts with the term “withdrawal executor.”

## Canonical plain withdrawal executor

`PlainWithdrawalExecutor` implements an ordinary payout as one withdraw-and-execute action.

Its constructor will pin one Portal and that Portal's asset. It will reject every other caller or asset.

Its committed user payload will contain:

```solidity
struct PlainWithdrawalPayload {
  address recipient;
  uint256 relayerTip;
}
```

The canonical ABI encoding is exactly 64 bytes. The executor will reject shorter, longer, or malformed encodings.

Its uncommitted relayer payload will contain:

```solidity
struct PlainRelayerPayload {
  address tipRecipient;
  address subsidyManager;
}
```

The canonical relayer encoding is exactly 64 bytes. A self-relayer will encode two zero addresses.

The executor will require a non-zero recipient and `relayerTip <= amount`.

The wallet will calculate the non-frozen executor amount before it submits the L2 call:

```text
executorAmount = amount - proverTip - min(FPC_FUNDING_CUT, amount - proverTip)
```

The canonical plain payload must require `relayerTip <= executorAmount` before L2 submission. A tip equal to the executor amount is valid.

A frozen Portal uses `amount - proverTip` because its FPC cut is zero. This wallet rule applies only to the canonical plain executor.

Generic executor payloads define their own value rules. The wallet must not apply the plain executor tip rule to them.

It will require a non-zero tip recipient when `relayerTip` or `subsidyManager` is non-zero.

It will transfer exactly `relayerTip` to `tipRecipient`. It will transfer exactly `amount - relayerTip` to `recipient`.

It will leave pre-existing token donations untouched. It will have no owner and no mutable state.

A zero relayer tip supports self-relay. A zero subsidy manager disables subsidy use.

The subsidy manager is not committed because it spends only its own budget. A relayer can select any compatible manager or no manager.

The executor will claim any subsidy before it transfers the user-funded tip. Both payments will use the same `tipRecipient`.

PR 9 will decode and validate the manager field but will not call it. PR 13 will add the manager call after its policy and authorization exist.

## Withdrawal payload availability

The Portal commitment protects payload integrity but does not make payload bytes available.

The existing unencrypted withdrawal log will remain the message-discovery source.

Replace its recipient and processor-tip fields with `executor` and `userPayloadHash`.

Keep its amount, prover tip, randomness, and TEE signature fields. Update the unconstrained withdrawal effect to the same content shape.

The wallet will keep loading the TEE signature from a capsule keyed by the withdrawal content hash.

PR 8 will add the typed L2 payload broadcast and durable relayer storage. It will not add a shadow payload to the current `withdraw` API.

PR 12 will batch `withdraw_and_execute` with its payload broadcast in the same transaction. The wallet will compute the key after simulation supplies withdrawal randomness.

The broadcast will contain the withdrawal content hash, payload length, and fixed-capacity payload fields.

Its public log will contain the content hash and a small type tag. Relayers will fetch the transaction calldata and persist the exact payload.

Type `1` means raw user payload bytes. The tag selects a delivery codec. It does not change the Portal commitment or executor input.

This channel will reuse the temporary-data pattern from L1 operation broadcast. It will provide 1 KiB and 16 KiB payload variants.

Payloads above 16 KiB will require out-of-band delivery. A later protocol version can add another fixed variant without changing Portal custody.

The relayer will verify `sha256_to_field(userPayload) == userPayloadHash` before it stores a withdrawal job.

Before that message exists, the relayer will store payload candidates by `(contentHash, payloadHash)`. A corrupt broadcast cannot replace another candidate.

PR 12 will select the candidate whose payload hash matches the withdrawal message. Repeated identical broadcasts will collapse into one candidate.

The L2 token does not need to validate the broadcast. Omitting the broadcast harms withdrawal liveness but cannot redirect funds.

Any party can later supply matching payload bytes out of band. The Portal accepts those bytes because the committed hash authenticates them.

If nobody can recover the payload, the withdrawal remains pending. The Portal cannot invent a fallback that the L2 message did not commit.

## Portal withdrawal flow

`withdraw` will use a cross-function settlement re-entry guard.

The function will perform these actions in order:

1. Validate initialization and the current freeze boundary.
2. Validate the transaction amount cap.
3. Reject a used withdrawal identifier.
4. Require a deployed, non-zero executor.
5. Verify the user payload hash.
6. Reconstruct the new L2-to-L1 message.
7. Resolve and verify the proven archive.
8. Verify the TEE finalization signature.
9. Mark the withdrawal identifier used.
10. Consume the Outbox message.
11. Calculate `amount - proverTip`.
12. Calculate the capped FPC cut, or zero while frozen.
13. Transfer the FPC cut to `FPCFunder`.
14. Transfer the remaining executor amount to the committed executor.
15. Call `IWithdrawalExecutor.execute` with the exact asset, amount, and payloads.
16. Emit the executor, withdrawal identifier, and executor amount.

Any later revert rolls back the replay state, Outbox consumption, transfers, and executor effects.

The Portal will not guard `deposit` with the settlement guard. An executor can redeposit a fallback during its call.

An executor cannot re-enter `withdraw`, any refund function, or `claimProverTips` during settlement.

## Refund flows

Refund arguments, Noir proofs, TEE signature domains, and public inputs remain unchanged.

Each refund uses its direct function:

- `refundFrozenNotes`
- `refundFrozenDeposit`
- `refundUnprocessedDeposit`

Each function validates its proof and replay key. It then pays `amount - processorTip` to the committed recipient.

The function pays `processorTip` to `msg.sender`. The Portal does not retain a later processor liability.

Refunds pay no prover tip and no FPC cut. They do not use the withdrawal executor interface.

The refund functions use the same settlement guard as `withdraw`.

## Prover claims and first-prover capture

First-prover identity is rollup-wide, but the target deployment has one Portal. Portal will own first-prover state for this version.

Do not add a new tracker contract. Extract shared tracking only when a deployed version needs several token Portals.

The existing `FirstProverProofSubmitter` will pin Portal and Rollup. It will keep no first-prover state.

The submitter will call Portal `prepareFirstProver`, submit the proof, and call Portal `recordFirstProver` in one transaction.

The submitter will preserve the current partial-proof and complete-proof failure rules.

Portal capture functions will validate the Rollup transition, proof length, submitter set, and transient preparation flag.

The Portal function will be named `claimProverTips`. It will not use `processProverClaims`.

For each claim, the Portal will verify the new withdrawal content, archive signature, Outbox membership, proof range, and first-prover identity.

The Portal will track both withdrawal identifiers and Outbox leaf identifiers. Neither identifier can authorize a second prover payment.

After all claims pass, the Portal will transfer the total committed prover tip to the eligible prover.

The claim batch remains atomic because every item has one operation type and one payout identity.

An optional prover subsidy manager can pay the same prover from its own balance after validation.

## Single-Portal Pool transition

Pool will become single-Portal and single-underlying-token before any responsibility moves out.

Its constructor will pin the underlying token. It cannot pin Portal because Portal still needs the Pool address at construction.

After Portal deployment, the owner will call a one-time `bindPortal` function. The function will reject a second binding.

`bindPortal` will require Portal to reference this Pool, the pinned token, and the same Rollup version.

The deployment will bind Portal and renounce Pool ownership in one deployment step.

Delete `$portalFor`, `$tokenOf`, multi-Portal registration, and Portal arguments from exit and prover calls.

This state remains useful after later steps. Deposit extraction leaves the same binding for Pool's single-exit path until Pool deletion.

## Early deposit extraction

Portal initially pins Pool for exit and prover-tip authority. PR 4 removes prover authority before gateway extraction.

Pool still controls exits at that point. Making both contracts pin each other at construction would create a deployment cycle.

Do not convert the combined Pool into a constructor-pinned deposit contract. That work would change state which the extraction immediately deletes.

Instead, extract the deposit path into a new `DepositGateway`. Its constructor will pin Portal and derive the underlying token from Portal.

Portal does not authorize the gateway. The gateway calls the same permissionless Portal `deposit` function as any direct depositor.

After prover migration and deposit extraction, Pool will retain only its temporary single-exit path.

Do not rename that residual contract. Delete it when Portal exits become direct.

The gateway can deploy after Portal, so its immutable Portal binding creates no constructor cycle.

During the transition, deploy Pool first. Then deploy Portal, `DepositGateway`, and the deposit subsidy manager in that order.

Constructor-configured adapters can accept several pay-in tokens. Every route will produce the one Portal token.

The gateway will keep the current SIPA-facing `relayedDeposit` shape. Account Registry contracts remain unchanged.

The gateway will have no owner. It will pin Portal, token, rollup version, Account Registry, and accepted swap adapters.

The registry getter will support current registration SIPAs only. The deposit path will not call the registry or Resolver.

`relayedDeposit` will be permissionless and will pull the exact input amount from `msg.sender`.

The caller will supply the recipient commitment, relayer, fee store, and subsidy manager.

These choices can affect only caller-supplied funds and the selected manager's budget. They cannot transfer existing Portal escrow.

Existing SIPAs will continue to supply their resolution-time fee store. Relayers can select a compatible subsidy manager.

### Permissionless deposit farm safety

A subsidy farmer can act as depositor and relayer. The sender-funded fee is therefore a transfer to itself.

Registry authentication does not remove this attack. An attacker can fund and sweep valid deployed SIPAs repeatedly.

The deposit manager must model the cheapest permissionless direct call. PR 1 must replace the current cheapest-SIPA gas measurement.

The modeled gas cost must not exceed the cheapest measured cost. The configured profit target must not exceed the accepted fee.

`setDepositConfig` will require `approximateMinProfit <= minFee`. A fee below `minFee` will receive zero subsidy.

The configured cap and available balance will also bound every quote.

The manager will pay at most one deposit subsidy in each transaction. This rule prevents repeated warm-state claims in one outer call.

These rules make repeated self-deposits non-profitable before FPC cuts. FPC cuts add cost but do not form the safety proof.

### Deposit swap adapters

Each non-underlying token will map to one constructor-configured adapter. No route setter will exist.

The initial mainnet adapter will swap USDC or USDT to DAI through Curve 3pool.

The fixed adapter will approve only the current input amount. It will remove the remaining venue allowance after the call.

The gateway will require the adapter to consume that complete amount. Fee-on-transfer input tokens will remain unsupported.

The adapter will use an external call boundary. The gateway will not use `delegatecall`.

The adapter will measure underlying output as a balance delta. Existing donations will not enter a deposit.

The gateway will also measure its own underlying balance delta. It will not trust an adapter's reported amount.

The current SIPA data contains no minimum output. The initial adapter will preserve the current zero-minimum behavior.

A new route requires a new gateway. New SIPA resolutions can select it without a Portal migration.

Previously funded SIPAs remain bound to their old deposit contract. Operators must keep that route available for sweep or recovery.

## Subsidies after the protocol hinge

Remove only withdrawal and refund subsidy integration before Portal exit dispatch disappears. Keep user-funded tips.

Deposit subsidy will remain during the refactor. Its farm model will assume a permissionless cheapest deposit path from PR 1.

Prover subsidy will also remain. PR 4 moves its flat claim-count policy to a typed Portal call.

After withdraw-and-execute lands, reintroduce normal withdrawal subsidy through `PlainWithdrawalExecutor`.

The plain executor will call `claimPlainWithdrawalSubsidy(tipRecipient)` on the relayer-selected manager.

The manager will pin its Portal, token, and authorized executor. It will pay the tip recipient directly from its own balance.

The manager will price a conservative gas lower bound at `block.basefee`. It will convert that cost through the configured ETH/USD feed.

The manager will not refund the priority fee. A block builder can recover that fee and farm any refund for it.

The quote will not include promised profit. It will not exceed the configured maximum or the manager balance.

A disabled configuration, invalid feed, stale feed, or non-positive feed value will produce a zero subsidy.

This bound makes subsidy farming unprofitable when the modeled gas does not exceed the cheapest valid outer transaction.

The manager will not read Portal calldata or operation selectors. It will price only one known executor path.

The subsidy must not exceed a conservative lower bound for the cheapest valid outer transaction cost.

Farm-safety measurements must use repeated warm state, the shortest valid proof, the smallest payload, and zero user-funded tip.

An invalid oracle value, exhausted budget, or disabled configuration returns zero.

A manager revert causes the withdrawal to revert. The relayer can retry with the zero manager.

Move prover subsidy to the narrow `claimProverTips` call with no subsidy-free transition. Pass only claim count and eligible prover.

Do not reintroduce refund subsidies in this stack. Refund processor tips remain, and each refund family needs a separate measured policy.

A later refund subsidy design must use typed refund functions. It must not restore selector matching or mixed withdrawal pricing.

## Value conservation

For a successful non-frozen withdrawal:

```text
amount = proverTip + fpcCut + executorAmount
```

For a frozen withdrawal, `fpcCut` is zero.

For the plain executor:

```text
executorAmount = recipientAmount + relayerTip
```

Any withdrawal subsidy comes from the manager. It does not reduce `executorAmount` or Portal escrow.

For a successful refund:

```text
amount = recipientAmount + processorTip
```

For a direct underlying SIPA deposit:

```text
inputAmount = depositFee + portalGrossDeposit
portalGrossDeposit = creditedAmount + fpcCut
```

## Invariants

`INV-1 Portal authority:` Only a successful typed Portal operation can transfer Portal escrow.

`INV-2 Withdrawal commitment:` The Portal transfers funds only to the executor in the consumed L2 message.

`INV-3 Payload integrity:` The Portal calls the executor only with bytes matching the committed payload hash.

`INV-4 Atomic execution:` An executor failure leaves the withdrawal identifier and Outbox message unused.

`INV-5 Exact withdrawal value:` Each successful withdrawal follows its conservation rule and transfers no extra Portal funds.

`INV-6 Refund value:` Each successful refund pays only its recipient and successful submitter.

`INV-7 Prover reward:` The Portal pays each committed prover tip once to the recorded first eligible prover.

`INV-8 Replay protection:` A withdrawal identifier, claim leaf, or refund nullifier cannot authorize value twice.

`INV-9 Executor isolation:` Arbitrary protocol targets observe the withdrawal executor as caller, never the Portal.

`INV-10 Subsidy isolation:` A subsidy manager can transfer only its funded balance through its authorized consumer.

`INV-11 Donation isolation:` Existing gateway, adapter, canonical executor, or paid-call wrapper balances do not enter current accounting.

`INV-12 Freeze boundary:` The refactor preserves current freeze checkpoint, epoch, proof-depth, refund, and FPC-cut rules.

`INV-13 No policy selectors:` No protocol policy or subsidy decision depends on a decoded operation selector.

`INV-14 No batch coupling:` One withdrawal or refund failure cannot change another operation's state or retry budget.

`INV-15 Permissionless deposits:` A deposit caller can route only tokens that the gateway pulls from that caller during the current call.

## Trust and compromise effects

The Portal owner keeps current PCR0 approval and freeze powers. The owner gains no withdrawal, executor, or subsidy authority.

A malicious withdrawal executor can lose only withdrawals that commit to it. It cannot release unrelated Portal funds.

A malicious executor target sees the executor as caller. It cannot use the Portal address as an approval or authentication authority.

A malicious relayer can choose `relayerPayload`, gas, timing, and subsidy manager. It cannot change the executor or committed user payload.

A malicious deposit caller can choose routing arguments for its own input. It cannot spend gateway donations, Portal escrow, or manager funds outside manager policy.

A malicious payload broadcaster can withhold or corrupt payload bytes. The hash prevents substitution, but withholding can delay withdrawal.

A private builder can leak a relay or include its revert. This failure can cost relayer gas but cannot redirect committed principal.

A faulty `FirstProverProofSubmitter` can omit capture or block strict partial proofs. Portal checks prevent it from naming an ineligible prover.

A faulty deposit adapter can lose SIPA funds routed through it. It cannot access existing Portal escrow.

A subsidy manager owner can change or remove only its subsidy budget. Direct Portal and zero-manager paths remain available.

## Failure and recovery

If Portal validation fails, the withdrawal remains pending and funds remain in Portal escrow.

If executor transfer or execution fails, the full transaction reverts. Any caller can retry with the same committed payload.

If a relayer uses an incompatible payload or manager, its transaction reverts. Another relayer can submit valid data.

If payload bytes are lost, any matching copy restores liveness. No alternate payload or fallback can pass the Portal hash check.

If a refund fails, its nullifiers remain unused. Any caller with the authorized proof bundle can retry it.

If a prover claim fails, its identifiers remain unused. The eligible prover can retry without subsidy.

If a deposit adapter fails, the SIPA remains funded because the gateway transaction reverts.

If the Portal freezes, deposits stop. Proven pre-freeze withdrawals still execute with zero FPC cut.

Each executor must define its frozen fallback. The canonical plain executor needs no special frozen behavior.

## Limits

The Portal keeps `TX_AMOUNT_CAP`, the global rate limit, and current freeze snapshot limits.

Frozen-note refunds keep `MAX_FROZEN_NOTES_PER_REFUND`. Aztec contracts continue to define Inbox and Outbox proof bounds.

The Portal processes one withdrawal or refund per call. The Ethereum block gas limit bounds prover-claim batches.

The payload broadcaster will expose fixed maximum sizes. A payload above the largest size requires out-of-band delivery.

Each subsidy manager has a per-operation cap and finite balance. An exhausted manager returns zero.

Each Deposit Gateway supports only constructor-configured input tokens and adapters.

## Deployment and compatibility

The withdrawal content change requires a new paired L2 token and Portal deployment. An existing immutable Portal cannot adopt it in place.

This refactor targets the next protocol version. It does not change a launched version's message interpretation.

Operators must keep the old Portal, Pool, relayer, and subsidy contracts available for old pending operations.

The new deployment will contain one Portal and one Deposit Gateway for each asset. One proof submitter will serve each rollup version.

No migration step may transfer user escrow through an owner-only function.

The resolver can point new SIPA resolutions at the new Deposit Gateway. This configuration change does not alter Account Registry contract behavior.

## Validation

### Withdrawal protocol

- Add Noir, TypeScript, and Solidity parity fixtures for the new content hash. These tests prove `INV-2` and `INV-3`.
- Test payload hash mismatch, zero executor, and executor without code. These tests prove `INV-2` and `INV-3`.
- Test executor success, revert, out-of-gas, and nested settlement calls. These tests prove `INV-4`, `INV-8`, and `INV-9`.
- Test executor redeposit during settlement. This test proves the intended selective re-entry boundary.
- Test FPC cuts before freeze, capped cuts, and zero cuts after freeze. These tests prove `INV-5` and `INV-12`.
- Test canonical executor donations, zero tips, full tips, and invalid tips. These tests prove `INV-5` and `INV-11`.
- Accept a canonical relayer tip equal to the executor amount. Reject an amount that is one unit larger before L2 submission.
- Test the canonical tip bound with the normal FPC cut and with the zero frozen cut. Do not apply this bound to generic executors.

### Payload availability and relayer

- Test withdrawal log, effect, and TEE signature capsule layouts across Noir and TypeScript.
- Test atomic withdrawal and payload broadcast from the wallet. These tests prove the normal availability path.
- Test relayer persistence before transaction data expires. These tests prove restart recovery.
- Test missed broadcast, later payload supply, corrupt payload, and duplicate payload. These tests prove `INV-3` and liveness recovery.
- Test `OperationExecutor` payout deltas, donations, lost races, re-entry, and minimum payout. These tests prove `INV-10` and `INV-11`.
- Run one-job success, retry, replacement, restart, and reorg tests. These tests prove `INV-14`.

### Refunds and prover claims

- Compare every refund public-input array before and after the refactor. These tests prove `INV-6` and `INV-12`.
- Fuzz duplicate withdrawal identifiers, claim leaves, and refund nullifiers. These tests prove `INV-7` and `INV-8`.
- Test wrong provers, competing proof lengths, epoch boundaries, and repeated capture. These tests prove `INV-7`.
- Repeat every freeze-boundary test against the renamed functions. These tests prove `INV-12`.

### Periphery and subsidies

- Test Pool binding with the correct Portal, token, Pool address, Rollup, and version.
- Reject zero, repeated, mismatched-token, mismatched-Pool, and mismatched-version Pool bindings.
- Measure direct permissionless deposits under the cheapest warm state. Verify that the deposit subsidy cannot produce positive farming yield.
- Test gateway and adapter donations, output mismatch, re-entry, and revert behavior. These tests prove `INV-11`.
- Test unauthorized subsidy calls, manager mismatch, exhaustion, and zero-manager retries. These tests prove `INV-10`.
- Measure warm-state subsidy farming for the canonical plain executor. These tests prove the economic condition behind `INV-10`.
- Run a mainnet fork test for each configured deposit adapter.

### Repository checks

- Run focused L1, Noir, TypeScript, relayer, and end-to-end tests for each pull request.
- Run full format checks before each push.
- Run full TypeScript lint after shared ABI, export, or generated-output changes.
- Search deployed code for removed `POOL`, `RewardContext`, policy selector, dispatcher, and Portal `release` surfaces.
- Search Portal operation names for remaining `process*` or `_run*` functions.

## Alignment with the source comments

The design adopts these recommendations:

- Remove protocol identity checks from deposit routing.
- Delete withdrawal and refund batching.
- Make `DepositGateway` serve one Portal and underlying token.
- Pin that Portal in the gateway constructor.
- Delete opaque Portal dispatch and selector matching.
- Use direct `withdraw` and direct refund names.
- Move prover-tip authority into the Portal boundary.
- Move first-prover capture into Portal without adding a tracker.
- Delete Pool before withdraw-and-execute lands.
- Remove normal processor tips through withdraw-and-execute.
- Reintroduce withdrawal subsidy through replaceable executors.
- Let the relayer submit generic Ethereum calldata.
- Keep the Account Registry refactor independent.
- Target the next protocol version, not the current launch.

The design makes three deliberate changes from the earlier plans.

First, deposit routing stays outside Portal custody. Moving SIPA and Curve policy into Portal would make deposit-route changes require a custody migration.

Second, payload broadcast is part of the design. Full withdraw-and-execute is not complete until relayers can recover committed bytes.

Third, the executor call includes the Portal asset and exact current amount. Canonical executors can then exclude donated or stranded balances.

## Rejected alternatives

### Defer withdraw-and-execute

This option creates temporary processor-tip and subsidy architecture. A later protocol change must remove it.

### Keep `PortalOperationExecutor`

This wrapper duplicates `OperationExecutor` and conflicts with the committed withdrawal executor role.

The generic wrapper already enforces relayer payout. The committed executor already owns action and subsidy behavior.

### Merge all Pool code into Portal

This option moves deposit routing, Curve routes, and deposit subsidy policy into custody code.

### Pin Pool and Portal to each other in constructors

Two constructor immutables create a deployment cycle. Mutable registration or predicted addresses add unnecessary state.

PR 3 instead pins Pool's token in its constructor and binds Portal once after deployment.

The one-time binding is not mutable configuration. Deployment renounces Pool ownership after the binding.

### Keep protocol operation selectors

Typed Portal functions and typed executor subsidy calls make policy selectors unnecessary.

### Use an ERC-4337 bundler as the contract boundary

Portal withdrawals are permissionless L1 calls with token payouts. They are not user operations from an account contract.

A relayer implementation can still use ERC-4337 infrastructure internally.

### Add a shared first-prover tracker now

The target version has one Portal. A shared tracker adds a contract and another immutable trust boundary without current reuse.

Move the state to Portal before gateway extraction. Reconsider a shared tracker when one version supports several token Portals.

## Incremental pull-request guide

Each pull request must update affected conceptual documentation. Use `gh stack`, with every pull request targeting `main`.

This order keeps deposit and prover subsidies active. Exit subsidy is absent only from PR 10 through PR 12.

### PR 1: Remove protocol identity pinning from deposits

- Add focused tests for direct callers, fee stores, supported tokens, and donation isolation.
- Remove Resolver-based SIPA authentication from `relayedDeposit`.
- Keep the registry getter for current registration SIPA compatibility.
- Measure the cheapest permissionless deposit path.
- Update deposit subsidy gas constants and prove the farm-safety inequalities.
- Make no Account Registry or registration behavior change.

### PR 2: Remove exit batching

- Replace `Pool.processWithdrawals` with one `relayExit` operation.
- Let Portal failure revert the complete call.
- Call existing `batchWithdrawalSubsidy` with a fixed count of one.
- Preserve current frozen and non-frozen subsidy schedules.
- Change relayer storage and scheduling to one exit job per transaction.
- Keep each job in the shared L1 submission batcher.
- Delete batch selection, partial-success, and rollback machinery.
- Add characterization fixtures for hashes, refunds, freezes, tips, and retries.

### PR 3: Make Pool single-Portal and single-underlying-token

- Pin the underlying token in the Pool constructor.
- Replace Portal and token mappings with one stored Portal.
- Add one-time `bindPortal` after Portal deployment.
- Validate Pool, token, Rollup, and version bindings.
- Remove Portal arguments from exit and prover calls.
- Bind Portal and renounce Pool ownership during deployment.
- Reject missing and repeated Portal bindings.

### PR 4: Move prover state and claims into Portal

- Add `claimProverTips` with direct claim validation and exact tip payout.
- Apply the settlement guard to `claimProverTips`.
- Move first-prover state, preparation, and recording into Portal.
- Point the existing `FirstProverProofSubmitter` at Portal.
- Extract prover pricing into `ProverSubsidyManager`.
- Re-gate prover subsidy on Portal without changing its policy.
- Remove prover fields and functions from the exit subsidy manager.
- Delete Pool's prover and first-prover responsibilities.
- Keep the current partial-proof and complete-proof failure rules.

### PR 5: Extract the single-Portal Deposit Gateway

- Add `DepositGateway` with immutable Portal, token, rollup version, and registry bindings.
- Move `relayedDeposit`, fee handling, token routes, and swaps from Pool.
- Re-gate `DepositSubsidyManager` on the gateway.
- Point new SIPAs and deployment configuration at the gateway.
- Keep old-version SIPAs and Pool deployments available.
- Leave Pool with only its temporary single-exit path.

### PR 6: Extract immutable deposit swap adapters

- Move USDC and USDT Curve routes into an external fixed adapter.
- Configure token-to-adapter pairs at gateway construction.
- Add exact approvals, balance-delta checks, and re-entry protection.
- Update deposit subsidy gas measurements for the final route.
- Add mainnet fork measurements and donation tests.

### PR 7: Harden generic paid-call execution

- Change `OperationExecutor` to use payout balance deltas.
- Add its re-entry guard.
- Preserve the generic target, calldata, payout token, and minimum payout interface.
- Update L1 operation and FPC funding tests before withdrawals depend on this contract.

### PR 8: Add withdrawal payload broadcast

- Add the typed fixed-size L2 payload broadcast channel.
- Add payload codecs, client broadcast helpers, and relayer payload persistence.
- Key payloads by the future content-hash shape without switching the token message.
- Do not add a shadow payload to the current withdrawal API.
- Add missed-data and out-of-band recovery tests.

### PR 9: Add withdrawal executor primitives

- Add `IWithdrawalExecutor` without connecting it to Portal settlement.
- Add the ownerless `PlainWithdrawalExecutor` with an immutable Portal binding.
- Add exact-amount, donation, caller, payload, and tip tests.
- Deploy these contracts only with the new protocol version.

### PR 10: Remove withdrawal and refund subsidy

- Remove exit subsidy calls and caller-supplied subsidy contexts.
- Delete the legacy withdrawal subsidy manager and its exit pricing fields.
- Deploy the existing prover subsidy manager through its own script.
- Keep deposit subsidy, prover subsidy, and all user-funded tips.
- Add no replacement selector classification or temporary subsidy interface.
- Delete relayer policy selectors and stored policy data.
- Keep only the Solidity selector dispatcher that the temporary Pool still needs.

### PR 11: Make Portal exits direct and typed

- Route relayers directly to `withdraw` and the three refund functions.
- Pay current processor tips to each successful function caller.
- Delete Pool, `processWithdrawal(bytes)`, and `Decoder`.
- Delete the remaining Solidity exit selectors with that dispatcher.
- Delete reward results, policy data, operation selectors, and direct-call restrictions.
- Delete duplicate `_run*` helpers.
- Delete Portal `release`, the `POOL` immutable, and Pool registration.

### PR 12: Switch fully to withdraw-and-execute

- Change the Noir token function, effect, log, and withdrawal content hash.
- Batch each wallet withdrawal with its payload broadcast after simulation supplies randomness.
- Change Portal `withdraw` to verify payloads, transfer to the executor, and call it atomically.
- Remove normal withdrawal `processorTip` from Noir, Portal, clients, and relayer jobs.
- Guard withdrawals, refunds, and `claimProverTips` against settlement re-entry.
- Update prover-claim content for the new message.
- Route withdrawal relays through generic target and calldata jobs.
- Keep withdrawal jobs in the shared L1 submission batcher.
- Remove withdrawal-specific transaction publication logic.
- Keep this protocol switch in one cross-layer pull request.
- Do not support both normal withdrawal formats in one Portal.

### PR 13: Add plain withdrawal subsidy

- Add `claimPlainWithdrawalSubsidy` to a manager pinned to Portal and `PlainWithdrawalExecutor`.
- Let the relayer select a compatible manager through `relayerPayload`.
- Pay subsidy directly to the relayer tip recipient.
- Add warm-state farm-safety measurements.
- Keep zero-manager execution available.

### PR 14: Remove transition surfaces

- Delete legacy Pool artifacts, old withdrawal types, selector tables, batch options, and obsolete manifest keys.
- Regenerate ABIs, constants, and parity fixtures.
- Update deployment and operational documentation.
- Verify support for old-version pending withdrawals remains separate and available.

Stop this stack before protocol-specific DeFi executors. Design and review each such executor as isolated periphery.
