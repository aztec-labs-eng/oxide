# Withdraw-and-Execute: Executor Approach

> Withdraw-and-swap, row 1 of [Aztec Actions coverage](#aztec-actions-coverage), still uses a different mechanism: the user withdraws to the counterfactual address of a `SwapEscrow` clone, and then a relayer deploys that clone and calls its `execute`, which does the swap. On a route other than ETH, the escrow can also swap up to 50 DAI to ETH for the recipient's gas. zk.money owns that feature. That mechanism pays two tips, because the withdrawal and the swap are not atomic (to be re-implemented on top of this spec).

The committed call runs through an **executor** contract the message names.

The protocol has no gas field: gas policy (such as `minGas`) lives in the user payload, which the message commits to only through `userPayloadHash`. A relayer bounds its own worst-case cost through the transaction gas limit it sets, and private submission makes a reverting attempt free. The Portal has no processor-tip concept: the relayer tip lives in the user payload, and the relayer guarantees its own payment through atomic private submission (see [Relayer compensation](#relayer-compensation)).

---

## New executor contract

The Portal must never be the `msg.sender` from which committed code runs, as that would endanger the funds the Portal holds. The withdrawn funds are handed to the executor and the execution happens from there.

The executor is a neutral contract with no privileged relationship with the Portal.

Related notes:

1. The portal is not subsidy aware: the plain withdrawal executor pays its withdrawal subsidy, and a relayer sends a stablecoin withdrawal to the withdrawal subsidy of the stablecoin withdrawal executor, which forwards it to the portal and pays the relayer's gas,
2. the executor should also handle recovery in case the relevant operation reverts. (Full executor design is not a concern of this spec),
3. the relayer needs no understanding of the executor: profitability comes from simulation, payment safety from an assertion wrapper (see [Relayer compensation](#relayer-compensation)).

## Message

The L2→L1 message hash folds in the standard withdrawal fields — `amount`, `proverTip`, `randomness` — alongside:

- `executor` — the executor contract the Portal hands the funds to and calls,
- `userPayloadHash` — hash of the user payload, using the protocol's truncated-sha256 convention (`sha256_to_field` in aztec-nr, `Hash.sha256ToField` on L1) so it fits a single BN254 field on L2.

The payload itself is broadcasted on L2 to the relayer network; the Portal recomputes `userPayloadHash` against the supplied bytes and rejects any mismatch.

> The message carries no asset field — the Portal serves exactly one asset, fixed at deployment, and the message's recipient is the Portal. It also carries no call target, fallback recipient, deadline, or gas budget — all of those live in the user payload and are enforced by the executor (see [Why `minGas` is needed](#why-mingas-is-needed)). Every message field is one the Portal itself acts on; anything the Portal would merely forward belongs in the payload.

---

## Portal processing

In `withdraw` the Portal runs the usual withdrawal processing and then:

1. transfers `amount − proverTip` of the portal asset to the message-committed `executor`,
2. calls it, forwarding all remaining gas:

```solidity
interface IExecutor {
  enum Flow {
    Withdrawal,
    FrozenNotesRefund,
    FrozenDepositsRefund,
    UnprocessedDepositRefund
  }

  function execute(Flow _flow, uint256 _amount, bytes calldata _userPayload, bytes calldata _relayerPayload) external;
}
```

> **Note:** The refund flows use the same executor approach. The Portal gives the flow type to the executor because the subsidies are different for each flow.

`_userPayload` is the message-committed payload. `_relayerPayload` is supplied by the relayer and forwarded without interpretation. The Portal does not decode it (see [Relayer compensation](#relayer-compensation) for its purpose).

If the executor call reverts, the Portal reverts the whole transaction and the message stays pending.
Fallback mechanism is up to the executor to handle.

## Relayer compensation

The Portal knows nothing about relayer tips.
The user payload commits a tip amount; the executor pays it to a recipient the relayer names in `_relayerPayload`.

---

## L2 token contract

The L2 token is per-asset, like its Portal: the pair `(portal, asset)` is fixed at deployment and the two contracts point at each other one-to-one, so `withdraw` names no asset.
This is what the signature of the `withdraw` function would look like:

```noir
#[authorize_once("from", "authwit_nonce")]
#[external("private")]
fn withdraw(
    from: AztecAddress,
    executor: EthAddress,
    user_payload_hash: Field, // sha256_to_field of the payload, computed off-circuit by the wallet
    amount: u128,
    prover_tip: u128,
    authwit_nonce: Field,
)
```

`withdraw_batch` makes up to 8 withdrawals to one executor and payload under one authorization. It takes a list of amounts and a list of prover tips in place of `amount` and `prover_tip`, spends the total once, and creates one change note. Each amount gives the same withdrawal message as a `withdraw` of that amount, so the Portal and the executor handle each withdrawal separately, and some of them can finalize before others.

### Why the contract takes the hash, not the payload

Noir has no dynamically sized types: every array length is a compile-time constant, and `BoundedVec<u8, MAX>` only gives a runtime length under a compile-time cap. So "arbitrary-length bytes" as a function argument does not exist. It is also unnecessary:

- The hash _is_ the user's intent — the user authorizes it via the authwit/entrypoint, so there is nothing for the circuit to verify. Constraining `user_payload_hash == sha256_to_field(payload)` in-circuit would only burn constraints (hashing arbitrary-size input is expensive in Noir) to check a value against itself.
- The Portal is the party that enforces `Hash.sha256ToField(payload) == userPayloadHash` in `withdraw`, where hashing is a cheap precompile call.

### Broadcasting the payload

Terminology:

- **Finalization data**: the preimage of the withdrawal message and the TEE signature from the initiation.
- **Finalization request**: the encoded finalization data that the wallet broadcasts to the relayers as an L1 operation.
- **Initiation tx**: the L2 transaction that initiated the withdrawal.

The wallet broadcasts a finalization request as a standard L1 operation, in the format of zk.money's relayer, in the same tx as `OxideToken::withdraw`, with the `MessageInOutbox` condition. Its `target` is the Portal. For a stablecoin withdrawal, it is the withdrawal subsidy of the stablecoin withdrawal executor, which forwards the withdrawal to the Portal and pays the relayer's gas. The executor does not name its subsidy, so the wallet takes both addresses from the deployment manifest. A relayer accepts a target that is the Portal or that names the Portal in `PORTAL()`. The request carries `executor`, `amount`, `proverTip`, `randomness`, `withdrawalSignature` (the TEE signature from the initiation), and `userPayload`. The relayer recomputes the withdrawal message hash from this data and drops the request if the initiation tx did not attest and send that message. When the withdrawal message is available on L1, the relayer gets the Outbox membership witness and a TEE finalization signature over that checkpoint's archive, and it sends the `withdraw` call to the target.

### Recovery

The withdrawal owner must be able to recover the withdrawal from onchain data alone: to finalize it if relayers fail to do so, and to rebuild the activity history for UI purposes when a wallet is restored just from its keys.
For this reason the recovery data is delivered to the owner as a private log. `OxideToken::withdraw` emits one `WithdrawalRecoveryChunk`. If an app needs more chunks, `withdraw` calls the token-only `OxideToken::emit_withdrawal_recovery_chunk`, which emits the next chunk and calls itself while more chunks remain.

`OxideToken::withdraw_batch` emits the chunks of all its withdrawals, in the order of the withdrawals. A call can make at most 8 nested calls, so one nested call for each chunk does not fit. The batch thus emits up to 8 chunks itself, and the token-only `OxideToken::emit_batch_recovery_chunks` emits up to 8 more and calls itself while more chunks remain.

The wallet then assembles these chunks in the order they were emitted within the given transaction.

## Implementation notes

### Plain withdrawals

Plain withdrawals are just `withdraw` through a canonical **payout executor**: payload is `(recipient, relayerTip)`.
The executor pays the withdrawal fee, then pays `relayerTip` and its own withdrawal subsidy to the relayer-named recipient, and transfers the remainder to `recipient`.
Self-relay is `relayerTip = 0` and calling `Portal::withdraw` directly.
The plain withdrawal executor is the Portal's default executor: the refund flows and the escrow withdrawals use it.

### Stablecoin withdrawals

Each bridge also deploys a canonical **stablecoin withdrawal executor** next to the plain withdrawal executor, with the same withdrawal fee and its own withdrawal subsidy. A wallet picks the executor that its withdrawal names, so a wallet that encodes the plain payload keeps working while other wallets move to the stablecoin payload.

The user payload picks the output token: the portal's asset, or USDC or USDT on mainnet. The executor swaps DAI through the fixed Maker LitePSM (USDC) or Curve 3pool (USDT). All output tokens use the same packed payload, so that the withdrawal and a memo of up to 57 bytes fit in one [recovery](#recovery) chunk. Every stablecoin withdrawal payload commits to a recovery account.
The executor pays the withdrawal fee, then pays `relayerTip` in the portal's asset to the relayer-named recipient, and pays the remainder to `recipient`. All of this occurs in one L1 transaction.
A relayer sends the withdrawal to the withdrawal subsidy that the executor created. The subsidy forwards it to the portal and pays the relayer's gas, with the gas of the swap and of the gas share, up to a gas ceiling for each output token.
Self-relay is `relayerTip = 0` and calling `Portal::withdraw` directly, which the withdrawal subsidy does not pay.
The subsidy also does not pay a withdrawal whose recipient can change the gas that the subsidy calculates: a gas share to a recipient with code, and a recipient that is the relayer, the subsidy, or the pool that the output token comes from. Such a withdrawal still runs, and the relayer gets only `relayerTip`.

On mainnet, the payload can also ask for a gas share of at most 50 DAI, so that a new L1 address can pay for its first transactions. The executor swaps the gas share to ETH on a fixed Uniswap pool and sends the ETH to `recipient` in the same transaction. The swap must give at least the ETH/USD feed value less 2%. If it gives less, the executor does not swap and pays that DAI with the remainder. If the feed price is not valid or not recent, the withdrawal reverts and stays pending until the feed price is valid again or the recovery account redirects it.

A wallet sets `minOut` from a quote, which simulates the executor's `execute` as the portal calls it. The quote prices a gas share that the executor does not swap now as swapped, so that `minOut` stays valid if the swap gives enough ETH at finalization.

If the payout fails, for example because the swap fails or `recipient` does not accept ETH, the withdrawal stays pending. The account that the payload commits to can sign a recovery of a pending withdrawal that names a new recipient, and anyone can send it. The recovery does not need a failed payout first. The executor then pays the portal's asset to that recipient, with no tip and no subsidy.

### Reentrancy

The Portal needs selective re-entrancy guards: re-entry into `withdraw` is blocked while re-deposit stays open (the executor's fallback path redeposits).
Checks-effects-interactions is not sufficient even though `withdraw` emits a nullifier first, because re-entry into the executor before a message is processed must also be prevented (and this could be achieved by re-entering by processing another message).

---

## Periphery: example executor and thin relayer wrapper

Neither contract below is enshrined — they only illustrate one way to fill the roles the spec leaves open.
They are included so the core design's viability can be judged end to end.

### Example executor

The user payload is an ABI-encoded struct the executor defines; the Portal never inspects it:

```solidity
struct UserPayload {
  address target;                       // the address the executor calls
  bytes callData;                       // forwarded to target
  uint128 relayerTip;                   // paid to the relayer-named recipient on successful execution
  uint128 fallbackRelayerTip;           // paid instead of `relayerTip` on any fallback path
  bytes32 fallbackRecipientCommitment;  // fallback funds are redeposited into the Portal under this commitment
  address postFreezeFallbackRecipient;  // receives fallback funds directly when the Portal is frozen
  uint256 deadline;                     // after this timestamp the action is skipped
  uint256 minGas;                       // minimum gas guaranteed to the target call
}
```

`_relayerPayload` is just the tip recipient address. `execute` then:

1. decodes both payloads,
2. if `block.timestamp > deadline`, pays `fallbackRelayerTip` to the tip recipient, falls back with the remaining balance and returns,
3. approves `target` for the remaining balance, then — reverting unless `gasleft() · 63/64 ≥ minGas` — calls `target` with `callData`, forwarding `minGas`,
4. if the call succeeded, pays `relayerTip` to the tip recipient and falls back with any leftover; if it reverted, pays `fallbackRelayerTip` and falls back with everything.

"Falling back" means redepositing the funds into the Portal under `fallbackRecipientCommitment`; if the Portal is frozen, the funds are transferred to `postFreezeFallbackRecipient` instead.

The executor holds no state between calls and has no owner; a bad executor can only lose the funds of the messages that named it.

#### Why the tip is path-dependent

A flat tip could make waiting out the deadline, or engineering a revert of the underlying call, rational.
The fallback path therefore pays the relayer less.

#### Why `minGas` is needed

Relaying is permissionless and the executor has a fallback path.
Without a floor, anyone could relay with just enough gas that the `target` call fails, forcing the fallback redeposit — the message is consumed and the user's intent destroyed even though it would have succeeded with honest gas.

The floor guards the gas _delivered to `target`_, so it sits immediately before that call.
EIP-150 forwards only 63/64 of the gas at a call site into the inner frame, and `execute` also spends on decoding and the approve, so `execute` reverts unless `gasleft() · 63/64 ≥ minGas` and then forwards `minGas`.

### Thin relayer wrapper

The wrapper turns "did I get paid" into a revert condition, which private submission converts into a dropped, unpaid transaction (see [Relayer compensation](#relayer-compensation)):

```solidity
function relay(WithdrawArgs calldata _args, IERC20 _asset, address _tipRecipient, uint256 _minTip) external {
  uint256 balanceBefore = _asset.balanceOf(_tipRecipient);
  PORTAL.withdraw(_args);
  require(_asset.balanceOf(_tipRecipient) - balanceBefore >= _minTip);
}
```

The relayer simulates the call to price it, submits it privately, and never needs to decode the user payload or know which executor implementation the message committed to. Against the example executor, a relayer targeting execution sets `_minTip` to the payload's `relayerTip`: if state drift lands the call on a fallback path at inclusion time, only `fallbackRelayerTip` is paid, the wrapper reverts, and the transaction is dropped unpaid — the message stays pending instead of the relayer being underpaid.

## Risks and side notes

### Flashbots dependency

The biggest risk of this approach is the dependency on Flashbots Protect and on builders staying honest — persistent front-running of relayers would kill the relayer network.
Two escape hatches keep this from being a hard dependency: an executor that gives relayers revert protection itself (limit the gas of the call to `target` and handle the revert there) can ship quickly, and Flashbots Protect is not the only private-submission RPC with revert protection — MEV Blocker (CoW DAO) offers the same guarantee, and relayers can also submit directly to individual builders (e.g. Titan, beaverbuild) which accept private transactions and drop reverting ones by policy.

The probability of this materializing is low, and since sequencers are likely to eventually become relayers, longevity is not a design goal — this is a simple solution for the foreseeable future.

---

## Aztec Actions coverage

The Aztec Actions proposal — a standard for calling L1 contracts privately from Aztec — lists ten example flows and a set of product goals. How this design fares against them:

| #   | Flow                                                             | Covered                                                                                |
| --- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | Withdraw-and-swap funding an L1 payment link                     | ✓ swap executor with the SIPA address as receiver                                      |
| 2   | Vault deposit (Morpho), yield-bearing shares back on L2          | ✓ dedicated executor redepositing the shares under a commitment                        |
| 3   | CoW Swap limit order                                             | ✓ the [worked example](#worked-example-a-cow-swap-executor) below                      |
| 4   | Withdraw-and-swap paid to an L2 account                          | ✓ swap output redeposited under the recipient's commitment                             |
| 5   | Funding an L2 escrow in a different asset                        | ✓ same shape as 4                                                                      |
| 6   | Leverage loop (swap → open Trove → mint), position managed later | partial — one-shot works; later management hits the auth gap                           |
| 7   | Shared Trove at fixed LTVs                                       | ✓ pooled position contract as target                                                   |
| 8   | Lock-and-vote private governance (two transactions)              | partial — the vote rides a fee-only withdrawal; authenticating it hits the auth gap    |
| 9   | Rollup-version migration trigger                                 | partial — fee-only withdrawal, but a migrating user may hold nothing on the new rollup |
| 10  | One-transaction deposit into Railgun / privacy pools             | ✓ the example executor's exact shape                                                   |

The gaps behind the non-✓ rows and goals:

- **Fund-less calls.** An action that moves no principal — registering a vote, triggering a migration — rides a withdrawal whose `amount` is only `proverTip` plus the relayer tip: the executor pays the tip out and forwards the committed calldata with nothing left over.
- **Repeat interaction with an L1 position.** The target sees the executor as `msg.sender`, shared by every user, so a user-owned position contract cannot authenticate callers by address; signature therefore has to live in the `userPayload` which is not a problem.
- **Multi-asset input.** This is a TBD.
- **Latency.** Fast flows depend on partial epoch proofs, a rollup-side concern outside this spec. Non-interactivity rests on the payload broadcast, which is TBD.
- **Return leg.** Most flows end with assets back on L2; the deposit side they need is out of scope here but is easily achievable by just querying a resolver for SIPA (as is convenient during swaps) or by having the executor redeposit to a `recipientCommitment`.

---

## Worked example: a CoW Swap executor

CoW Swap is a good stress test because its settlement is asynchronous: the relayer's transaction can only _place_ an order; the swap lands later, in a solver's settlement transaction.
That cannot be phrased as calldata against the generic example executor — it sweeps everything back into the Portal the moment the target call returns, and it approves `target` where CoW pulls sell tokens through its vault relayer — so it takes a dedicated **CoW executor**.
This is the intended shape of the design: exotic intents become new executors.

The message commits the CoW executor as `executor`; the settlement contract and vault relayer are constants of the executor, so the payload names no call target.

### Payload

```solidity
struct CowSwapPayload {
  address buyToken;
  uint256 minBuyAmount;               // limit price: minimum buy amount for selling everything, fill-or-kill
  address receiver;                   // settlement pays the buy tokens straight here
  uint32 validTo;                     // order expiry; also the boundary between the place and refund paths
  bytes32 appData;                    // CoW app-data hash
  uint128 relayerTip;                 // paid in the sell asset for placement before validTo
  uint128 lateRelayTip;               // paid instead of relayerTip for relaying after validTo
  uint128 refundTip;                  // paid to whoever refunds an expired order
  bytes32 refundRecipientCommitment;  // refunded funds are redeposited under this commitment
  address postFreezeRefundRecipient;  // receives refunded funds directly when the Portal is frozen
}
```

### Placement

A CoW order is an off-chain intent — sell token, buy token, amounts, expiry, receiver — posted to CoW's orderbook.
Nothing happens on-chain until a solver includes the order in a settlement transaction; at that moment CoW's settlement contract verifies that the order's owner authorized exactly these terms, pulls the sell tokens from the owner through an ERC-20 allowance granted to CoW's vault relayer, and pays the buy tokens to the receiver.

An EOA authorizes an order by ECDSA-signing its EIP-712 digest off-chain.
A contract has no key to sign with, so it authorizes by **pre-signing**: the owner calls `setPreSignature(orderUid, true)` on the settlement contract, flipping an on-chain consent flag for that single order — the UID binds the order digest, owner, and expiry — and settlement checks the flag where it would check a signature.
Authorization is `msg.sender`-based (only the owner can flip its flag), and clearing the flag cancels the order.
Here that owner — and so the pre-signing `msg.sender` — is the single-use order contract holding the escrow: it flips its own flag inside the relay transaction, so the user sends no L1 transaction.
ERC-1271 would work equally; pre-signing is the simplest of CoW's contract-compatible schemes.

Each order will live in its own single-use **order escrow contract** where it will wait for settlement.

This is the order placement flow:

1. The app offchain places the order into the cow.swap orderbook (all the info is known ahead of time due to CREATE2 in step 3),
2. Our CoW executor decodes both payloads. If `validTo` has already passed, it pays `lateRelayTip` to the relayer-named recipient and refunds the remainder (either by redepositing to `refundRecipientCommitment` or by sending the funds to `postFreezeRefundRecipient`),
3. otherwise pays `relayerTip` to the relayer-named recipient, deploys the order escrow contract at a CREATE2 address salted by the payload hash, and moves its entire balance of the calling Portal's asset into it — the executor itself holds nothing between calls, so the sweep carries exactly this withdrawal's funds and nothing else,
4. the order escrow contract approves the vault relayer and pre-signs the order it owns: sell its whole balance for at least `minBuyAmount` of `buyToken`, fill-or-kill, expiring at `validTo`, `feeAmount = 0` (the orderbook accepts only zero-fee orders; solvers take their fee from surplus),
5. at this point cow.swap notices the order as no longer pending and we are waiting for the solvers to do their thing and settle the order.

Note 1: If the offchain order was never posted to the orderbook — the app crashed, or the wallet never implemented it — anyone can still post it after the relay has landed as all the info is onchain.
Note 2: Identical payloads share a salt: a byte-identical duplicate withdrawal finds the address occupied and can be finalized only through the late-relay refund, so wallets keep every payload unique (e.g. a fresh `appData`).
Note 3: There is no `minGas` here: the only branch in `execute` keys on `validTo`, never on gas, so an undergassed placement reverts as a whole and the message stays pending — gas starvation cannot force a cheaper path.

### Settlement or refund

Exactly one of two things happens to an order contract's escrow:

- **A solver fills the order** before `validTo`: the vault relayer pulls the sell tokens and settlement pays the buy tokens directly to `receiver`; neither the executor nor the Portal is involved. `receiver` is a bare L1 address (here we could have the user query our resolver and get a SIPA - this would give us a re-deposit with the current infra. Cool!).
- **The order expires unfilled**: anyone calls `refund()` on the order contract, which clears the pre-signature, pays `refundTip` to the caller, and refunds the remainder. Settlement enforces `validTo` on-chain, so a refund can never race a fill. How to integrate this into some relayer network is not important now and is a TBD.
