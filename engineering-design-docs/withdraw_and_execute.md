# Withdraw-and-Execute

Atlatl can support a more flexible withdrawal mode where the L2→L1 message commits to an L1 action to run when the withdrawal exits. For example, a user can withdraw the Portal token and ask the L1 side to swap it into another token before sending funds to the recipient, in a single processor transaction.

The withdrawal carries two destinations: the action to perform before a deadline, and a fallback recipient that receives the underlying Portal token if that action is no longer reachable.

---

## Message commitment

The L2→L1 message hash folds in the standard withdrawal fields — `amount`, `processorTip`, `proverTip`, `randomness` — alongside an execution commitment:

- `fallbackRecipient` — receives the underlying token if the action is skipped.
- `initCodeHash` — `keccak256` of the contract creation code.
- `argsHash` — `keccak256` of the constructor arguments.
- `salt` — used as the CREATE2 salt for deployment.
- `deadline` — last L1 timestamp at which the Portal will attempt the action.

`initCode` and `args` themselves are not in the L2→L1 message; they are published off-chain and supplied to the Portal at finalisation. The Portal recomputes both hashes against the supplied bytes and rejects any mismatch. The CREATE2 address the funds will flow to is derived from `(Portal, salt, keccak256(initCode ‖ args))`.

`initCodeHash` and `argsHash` are kept as separate commitments rather than combined into one hash, so a processor that only supports a known set of action templates can screen messages by `initCodeHash` alone without having to acquire the off-chain data.

The enclave signs the augmented content under the standard `WITHDRAWAL_FINALIZED` recipe — ECDSA over `sha256(domain, archiveRoot, withdrawalId, messageHash)` — where `messageHash` now derives from the augmented content. The enclave attests that the L2 user authorised this exact commitment; it does not execute or validate the bytecode.

---

## Portal processing

At finalisation the Portal runs the usual checks — reconstruct the committed content, verify the TEE signature against a proven archive, verify Outbox membership, mark `withdrawalId` spent, consume the Outbox message — then branches on the deadline. The net amount available to the action or the fallback is `amount − processorTip − proverTip`.

### Before the deadline

If `block.timestamp <= deadline`, the Portal performs the action atomically. It transfers `netAmount` of the underlying token to the CREATE2 address, then deploys a contract at that address with the committed `initCode` and `args`. The constructor reads the pre-transferred balance and performs the committed action.

If deployment or constructor execution reverts, the entire finalisation reverts: the Outbox message is not consumed, `withdrawalId` is not marked spent, funds stay in the Portal, and another processor can retry while the deadline still holds.

### After the deadline

If `block.timestamp > deadline`, the Portal skips the action entirely and transfers `netAmount` of the underlying token to `fallbackRecipient`. This prevents the withdrawal from being stuck forever if the committed action can no longer succeed.

---

## Gas limit

The commitment does not carry a per-action gas limit. The constructor runs in the CREATE2 frame, which does not offer a clean per-constructor bound — a message-level `gasLimit` would not be reliably enforceable.

Execution-cost protection therefore lives off-chain. Processors simulate the deployment, decide whether the cost is worth the tip and any subsidy, and skip otherwise. Incentives align: the processor pays the L1 gas, so it gains nothing from finalising a withdrawal whose constructor consumes excessive gas or is likely to revert. If no processor finds the action economical, the withdrawal still terminates at the deadline via the fallback path.

---

## Processor incentives

A processor that monitors a withdraw-and-execute message can rationally wait until the deadline elapses and then process the cheap fallback path while collecting the same processor tip. Without a counter-incentive, withdrawals with weak processor competition would always fall back rather than execute.

To counter this, the Pool passes the `deadline` to the withdrawal subsidy manager as part of the processor reward context. Subsidy policy can then pay a higher subsidy when the message is processed before the deadline, so that executing the committed action remains the more profitable strategy.

---

## Pool integration

From the Pool's perspective, withdraw-and-execute is just another Portal operation, distinguished by its `operationSelector`. The Pool's per-withdrawal `processData` for this op carries the withdrawal content, the `initCode`, the `args`, the salt, the Outbox membership proof, and the TEE signature; the Pool does not interpret any of these — the Portal decodes and validates everything and returns the standard processor reward context.

The prover claim path is unchanged: prover incentives are tied to the proof that first made the message consumable, not to whether the action executed.

---

## Security considerations

The Portal accepts arbitrary committed bytecode. The commitment guarantees integrity — no processor can substitute different bytecode or args — but not safety: the Portal cannot tell whether the bytecode achieves the user's intended outcome. This mode is a user-selected execution path; wallets and apps can layer template restrictions or simulation on top, but the Portal only enforces that the supplied bytecode and args match the L2 commitment.

The committed bytecode runs mid-finalisation and can re-enter the Portal — either directly from the constructor or via any contract it calls. Such callbacks land on the Portal with `msg.sender` set to the executor contract, an attacker-chosen address from the Portal's perspective. The invariant the Portal must hold is therefore that no privileged entry point grants authority to anything other than the trusted Pool. The current Portal gates privileged calls on `msg.sender == pool`, which the executor cannot satisfy; preserving that gating as the Portal evolves is load-bearing for the safety of this mode.

Other constraints the design relies on:

- The TEE-signed commitment is per-withdrawal and bound by `withdrawalId`, reusing the existing replay protection.
- The Portal only transfers `netAmount` to either the deployed contract or the fallback recipient; tip accounting is unchanged.
- Pre-deadline failure reverts atomically, so the message remains reusable until the deadline.
- After the deadline, the Portal never attempts the action, so a stuck action cannot keep funds in escrow.

---

## Example: Swap

A swap can be implemented as a reusable template that swaps the Portal's underlying token for another token.

```solidity
struct SwapArgs {
    address tokenOut;
    uint256 minAmountOut;
    address recipient;
    address leftoverRecipient;
    address router;
}
```

The constructor performs the following steps:

1. Resolve `tokenIn` by calling `UNDERLYING()` on `msg.sender`.
2. Read the `tokenIn` balance of the contract as `amountIn`.
3. Approve `router` to spend exactly `amountIn`.
4. Execute the swap via `router` with `tokenIn`, `tokenOut`, `amountIn`, `minAmountOut`, `recipient`, and any other args the router requires.
5. Sweep any remaining `tokenIn` balance to `leftoverRecipient`.

The Portal transfers the withdrawal amount to the contract before deployment, so the constructor simply swaps whatever balance it finds.

This template trusts the selected router to enforce `minAmountOut`; wallets should restrict `router` to known implementations or use a stricter template that verifies the output balance delta itself.

Resolving `tokenIn` from the Portal rather than baking it into the creation code means every Portal shares the same `initCodeHash`. Processors that support this template support it for all Portals at once, and the constructor arguments describe only the user's intent — output token, slippage limit, swap route, recipient, and leftover destination.
