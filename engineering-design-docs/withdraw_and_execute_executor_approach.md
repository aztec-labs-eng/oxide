# Withdraw-and-Execute: Executor Approach

An alternative shape for [withdraw-and-execute](./withdraw_and_execute.md) in which the L2→L1 message commits to an arbitrary L1 call instead of a CREATE2 deployment. The committed call runs through a shared, stateless **executor** contract; anything the CREATE2 model expresses — including deploying a contract, via any factory — is expressible as calldata, so deployment stops being protocol surface.

The commitment carries explicit gas budgets for the action and its fallback. A processor's worst-case cost is therefore fixed by the message itself, and the tip is earned unconditionally: finalisation never reverts because the user's action failed.

# Design philosophy and requirements

The purpose of this system is to make it possible for Aztec to be the privacy layer of Ethereum.
This means that we need to achieve:
- arbitrary intent can be executed using this system,
- just like on Ethereum there are no whitelists and other related operational hassle, any ERC20 can work with the system out of the box,
- the portal is the contract that holds all the funds and since danger always lies in complexity whatever can be pushed out of it will be pushed out of it (if pracitcal, e.g. portal will not be subsidy aware),
- anyone can be a relayer,
- this is an MVP we are not optimizing yet.

### Note on the current Pool-Portal separation

We want to support multiple assets in one portal as otherwise the system could not be fully generalized (who will go through the hassle of deploying new portal for some random ERC20?).

As far as I am aware the motivation for the Pool-Portal separation was that we planned on keeping one portal per asset and having these separted then made it easier operation-wise for processors, provers etc.
Given that this is no longer the case I would merge these 2.
The separation was even originally not that great as the Pool had a total control over Portal assets via the release function which made the separation a bit fake.

---

## New executor contract

The Portal must never be the `msg.sender` from which committed code runs, as that would endanger the funds the Portal holds. The withdrawn funds are handed to the executor and the execution happens from there.

The executor is a neutral contract with no privileged relationship with the Portal, and it retains nothing across transactions: no balances, no allowances. Any funds the committed calls leave behind in it are unowned and claimable by the next caller, so they must be swept no matter what.

> Note: The portal is not processor subsidy aware as processor subsidy can be handled by the executor.

## Message

The L2→L1 message hash folds in the standard withdrawal fields — `amount`, `processorTip`, `proverTip`, `randomness` — alongside:

- `target` — the address the executor calls.
- `calldataHash` — `keccak256` of the call payload.
- `gasLimit` — gas budget for the action attempt.
- `transferGasLimit` — gas budget for the processor tip transfer (various implementations of ERC20 can have different transfer cost)

The payload itself is broadcasted on L2 to the relayer network; the Portal recomputes `calldataHash` against the supplied bytes and rejects any mismatch.

The maximum gas the execution can consume is `gasLimit - transferGasLimit` such that the processor can care only about gas limit when evaluating whether to execute a withdrawal.
We subtract the `transferGasLimit` because of the processor tip transfer.

> Note on batching: I would worry about processor batching in a future version as it's a good engineering principle to come up with an MVP first and here it got complicated with variable gas limits.

> Note that unlike in the previous spec there is no fallbackRecipient or deadline here as both can be implemented in the executor.

---

## Portal processing

At finalisation the Portal runs the usual checks then:
1. transfers `amount − processorTip − proverTip` to the executor,
2. Calls the executor with the gasLimit:

```solidity
interface IExecutor {
  function execute(IERC20 _token, address _target, bytes calldata _payload) external;
}

// in the Portal:
EXECUTOR.execute{ gas: gasLimit - transferGasLimit }(UNDERLYING, target, payload);
```

`_token` tells the executor what it received and must sweep; `_target` and `_payload` come straight from the message (the Portal checks `keccak256(_payload) == calldataHash`). Fallback recipient and deadline, when the user wants them, are encoded inside `_payload` and interpreted by the executor.

Before each capped attempt the Portal requires enough remaining gas to forward the full budget (a caller can pass at most 63/64 of remaining gas, per EIP-150). This makes any failure attributable to the action itself: a processor cannot under-fuel the transaction to starve the action into out-of-gas and divert the funds to the cheaper fallback path. An insufficient-gas finalisation reverts wholesale and the message stays consumable.

---

## Processor guarantees and incentives

The worst-case cost of processing is readable off the message alone: fixed verification overhead plus `gasLimit` plus `fallbackGasLimit`. With the tip unconditional, profitability is decidable without simulating the action and without restricting to known targets — an adversarial `target` can waste at most `gasLimit`, which the tip already prices in. The Portal ignores the action's return data, so a hostile target cannot inflate the processor's cost past the budget by return-bombing.

Two timing games remain: the post-deadline path is cheaper (no action attempt), and a processor can time processing to a moment the action is likely to fail — either way collecting the same tip while the user's intent is dropped. The Pool passes the `deadline` and the action outcome to the SubsidyManager as reward context, so subsidy policy can keep "process early, action succeeds" the most profitable strategy.

Pool integration is otherwise unchanged: withdraw-and-execute is another Portal operation behind an `operationSelector`, the per-withdrawal `processData` carries `target` and the calldata bytes, and prover incentives stay tied to the proof that made the message consumable.

---

## Comparison with the CREATE2 model

Both models run the committed code in a zero-authority frame; they differ in whether that frame is created per withdrawal or shared.

| | CREATE2 model | Executor model |
| --- | --- | --- |
| Authority frame | fresh contract per withdrawal, constructor is the action | one shared stateless contract |
| Code delivery | full `initCode` republished in calldata at every finalisation | pre-deployed template referenced by address; only args on-chain |
| Per-withdrawal overhead | CREATE2 deployment plus the bytecode calldata — tens of thousands of gas even for a fixed template | one cold call into the executor |
| Per-action gas bound | unenforceable — CREATE takes no gas argument and forwards all but 1/64 of available gas | native `CALL` gas argument, committed in the message |
| Processor cost protection | off-chain simulation, screening by `initCodeHash` | committed budgets; simulation and screening optional |
| Action failure | whole finalisation reverts; retry until the deadline | absorbed; immediate fallback, single attempt |
| Generality | arbitrary constructor logic | arbitrary calls; deployment expressible via a factory call |
| Enshrined surface | deploy-and-verify logic in the Portal (initcode concatenation, two-hash check, occupied-address edge when commitments collide) | capped-call machinery; plus one shared contract that must be correct once |
| Long-lived contracts | none (per-withdrawal contracts are dead after the constructor) | the executor and any templates |

The CREATE2 model's distinctive property — a funds address derivable before any code exists — buys nothing here, since the executor receives funds and runs the action in the same frame. Its lack of a per-action gas bound is what forces its cost protection off-chain and its failure semantics to revert-and-retry; the executor model's committed budgets replace both with guarantees.

---

## Example: swap, no per-withdrawal contract

The committed call targets a pre-deployed swap template shared by all users and Portals. Its args mirror the CREATE2 template's:

```solidity
struct SwapArgs {
    address tokenOut;
    uint256 minAmountOut;
    address recipient;
    address leftoverRecipient;
    address router;
}
```

The template resolves `tokenIn` from the calling Portal's `UNDERLYING()`, reads its own `tokenIn` balance as `amountIn`, approves the router for exactly `amountIn`, executes the swap with `minAmountOut` enforcement, and sweeps any residue to `leftoverRecipient`. Uniswap's pool-level swap callbacks are irrelevant to this design: only a contract implementing the callback may call a pool directly, and routers exist precisely to own that callback and pull input tokens via allowance — the template just approves and calls the router.

Reading the balance at runtime rather than committing an amount is what a bare Multicall3-style executor cannot express (static calldata cannot reference a runtime balance); this is the one reason to prefer a small template contract over raw committed multicalls for swaps.

### Swap and re-shield

The same shape composes into an atomic shielded-pool-A → swap → shielded-pool-B hop: a `SwapAndDeposit` template swaps as above, then approves Portal B and calls its `deposit` with a user-precommitted `recipientCommitment`. This works because `recipientCommitment` binds `(sharedSecretSalt, recipient)` but not the amount — the amount is a runtime argument carried in the L1→L2 message, and the recipient claims whatever amount the message records. The variable swap output therefore deposits cleanly under a commitment fixed at withdrawal time on L2.

Properties and caveats:

- Neither the L2 sender behind the withdrawal nor the L2 recipient behind the deposit is revealed; the depositor address on L1 is the shared template, uniform across users. The two Portals' events sit in one transaction with matching amounts, so the pool-to-pool hop itself is public.
- The action gets one attempt: if Portal B's deposit caps are full or slippage fails at that moment, the funds divert to `fallbackRecipient` for good. Processors have no obligation to simulate, so users rely on subsidy policy rewarding successful execution to steer processing toward moments the action succeeds.
- `gasLimit` must budget the whole chain — swap, approvals, and Portal B's deposit including its Inbox message.
- The fallback pays the underlying to `fallbackRecipient` in the clear, so users wanting the privacy property should use a fresh fallback address.

---

## Security considerations

The integrity/safety split is unchanged from the CREATE2 model: the commitment guarantees no processor can substitute a different call, not that the call achieves the user's intent. Wallets layer template restriction and simulation on top.

Committed calls run mid-finalisation and can re-enter the Portal — with the executor's address as `msg.sender`, an unprivileged address from the Portal's perspective. The load-bearing invariant is the same: no privileged Portal entry point may trust anything but the Pool. `withdrawalId` is marked spent before any external call, so re-entering the finalisation path replays nothing.

Specific to this design:

- The executor's statelessness is an invariant, not a convenience: a persistent allowance or balance would be spendable by any later caller's committed calls.
- The gas-sufficiency check before each capped attempt is load-bearing: without it, processors could manufacture action failures and farm the cheaper fallback path.
- Funds become permanently stuck only through user-committed values — a too-small `fallbackGasLimit` or a `fallbackRecipient` the token refuses. The Portal never re-attempts either path for a consumed message.
- Templates are shared infrastructure; a buggy template endangers every withdrawal targeting it, but users only face templates they chose to commit to.
