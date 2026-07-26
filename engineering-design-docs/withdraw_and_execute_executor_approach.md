# Withdraw-and-Execute: Executor Approach

An alternative shape for [withdraw-and-execute](./withdraw_and_execute.md) in which the L2→L1 message commits to an arbitrary L1 call instead of a CREATE2 deployment. The committed call runs through a stateless **executor** contract the message names; anything the CREATE2 model expresses — including deploying a contract, via any factory — is expressible as calldata, so deployment stops being protocol surface.

The protocol has no gas field: gas policy (such as `minGas`) lives in the user payload, which the message commits to only through `userPayloadHash`. A relayer bounds its own worst-case cost through the transaction gas limit it sets, and private submission makes a reverting attempt free. The Portal has no processor-tip concept: the relayer tip lives in the user payload, and the relayer guarantees its own payment through atomic private submission (see [Relayer compensation](#relayer-compensation)).

## Design philosophy

The purpose of this system is to make it possible for Aztec to be the privacy layer of Ethereum.
This means that we need to achieve:

- arbitrary intent can be executed using this system,
- just like on Ethereum there are no whitelists and other related operational hassle, any standard ERC20 (i.e. non-rebasing token) can work with the system out of the box,
- the relayers will want to use Flashbots Protect so let's just go all the way and make it core part of the spec and not worry about the "intent execution" reverts,
- the portal is the contract that holds all the funds and since danger always lies in complexity whatever can be pushed out of it will be pushed out of it if practical (e.g. portal will not be processor/relayer subsidy aware). Moving complexity to the periphery not only gives us security but it also gives us the ability to safely explore the design space in between releases. With this in mind broadcasting and executor are not enshrined and not considered in the core spec.

---

## New executor contract

The Portal must never be the `msg.sender` from which committed code runs, as that would endanger the funds the Portal holds. The withdrawn funds are handed to the executor and the execution happens from there.

The executor is a neutral contract with no privileged relationship with the Portal.

Related notes:

1. The portal is not subsidy aware as any subsidy can be handled by the executor,
2. the executor should also handle recovery in case the relevant operation reverts. (Full executor design is not a concern of this spec),
3. the relayer needs no understanding of the executor: profitability comes from simulation, payment safety from an assertion wrapper (see [Relayer compensation](#relayer-compensation)).

## Message

The L2→L1 message hash folds in the standard withdrawal fields — `amount`, `proverTip`, `randomness` — alongside:

- `asset` — the withdrawn asset,
- `executor` — the executor contract the Portal hands the funds to and calls,
- `userPayloadHash` — hash of the user payload, using the protocol's truncated-sha256 convention (`sha256_to_field` in aztec-nr, `Hash.sha256ToField` on L1) so it fits a single BN254 field on L2.

The payload itself is broadcasted on L2 to the relayer network; the Portal recomputes `userPayloadHash` against the supplied bytes and rejects any mismatch.

> The message carries no call target, fallback recipient, deadline, or gas budget — all of those live in the user payload and are enforced by the executor (see [Why `minGas` is needed](#why-mingas-is-needed)). Every message field is one the Portal itself acts on; anything the Portal would merely forward belongs in the payload.

---

## Portal processing

At finalisation the Portal runs the usual withdrawal processing and then:

1. transfers `amount − proverTip` to the message-committed `executor`,
2. calls it, forwarding all remaining gas:

```solidity
interface IExecutor {
  function execute(IERC20 _asset, bytes calldata _userPayload, bytes calldata _relayerPayload) external;
}

// in the Portal:
IExecutor(executor).execute(asset, userPayload, relayerPayload);
```

`_asset` tells the executor what it received and must sweep; `_userPayload` is the message-committed payload. `_relayerPayload` is supplied by the relayer and forwarded uninterpreted — the Portal has no notion of what it encodes (see [Relayer compensation](#relayer-compensation) for its purpose).

If the executor call reverts, the Portal reverts the whole transaction and the message stays pending.
Fallback mechanism is up to the executor to handle.

## Relayer compensation

The Portal knows nothing about relayer tips.
The user payload commits a tip amount; the executor pays it to a recipient the relayer names in `_relayerPayload`.
How the tip interacts with recovery is executor design.

Relayers will use Flashbots Protect to protect themselves against paying for reverting transactions since they have no guarantee of being first to relay.
The relayer will call the Portal through a thin wrapper contract and then `require` the tip recipient's asset-balance delta ≥ the expected tip, else revert (see [Thin relayer wrapper](#thin-relayer-wrapper)).
With this pattern the relayer can treat the executor and payload as a black box.

Revert protection is also what bounds the relayer's execution cost: the relayer prices the job by simulation and sets the transaction gas limit accordingly. If execution grows past that at inclusion time, the transaction runs out of gas, reverts, and is dropped unpaid — so a successful relay never costs more than the gas limit the relayer chose.

Limits of this infrastructure, accepted for the MVP:

- Ethereum mainnet (and Sepolia) only; revert protection is builder policy, not consensus — a reverting transaction can still land in rare cases (e.g. reorgs).
- The private flow trusts builders not to leak or front-run it.

---

## L2 token contract

In this model the L2 token would support multiple assets and a note would carry the `ETHAddress` of the L1 asset it corresponds to.
The deposit-side changes this requires (how an arbitrary ERC20 enters the Portal and is attributed on L2) are out of scope here beyond the [token-compatibility notes](#token-compatibility).
This is what the signature of the `withdraw_and_execute` function would look like:

```noir
#[authorize_once("from", "authwit_nonce")]
#[external("private")]
fn withdraw_and_execute(
    from: AztecAddress,
    asset: EthAddress,
    executor: EthAddress,
    user_payload_hash: Field, // sha256_to_field of the payload, computed off-circuit by the wallet
    amount: u128,
    prover_tip: u128,
    authwit_nonce: Field,
)
```

### Why the contract takes the hash, not the payload

Noir has no dynamically sized types: every array length is a compile-time constant, and `BoundedVec<u8, MAX>` only gives a runtime length under a compile-time cap. So "arbitrary-length bytes" as a function argument does not exist. It is also unnecessary:

- The hash _is_ the user's intent — the user authorizes it via the authwit/entrypoint, so there is nothing for the circuit to verify. Constraining `user_payload_hash == sha256_to_field(payload)` in-circuit would only burn constraints (hashing arbitrary-size input is expensive in Noir) to check a value against itself.
- The Portal is the party that enforces `Hash.sha256ToField(payload) == userPayloadHash` at finalisation, where hashing is a cheap precompile call.

### Broadcasting the payload

For the relayer to act, the payload bytes must reach the relayer network. Extending the current withdrawal broadcast log to carry them means picking a compile-time `MAX_PAYLOAD_LEN` and paying DA for it; per-tx log capacity bounds how large that cap can be. Payloads above the cap would have to be delivered offchain.

The L2 token is not concerned with broadcasting: users call `withdraw_and_execute` in a `BatchCall` together with a broadcast call.
This costs an extra kernel iteration, paid for by not baking a payload cap into the token.

The exact broadcasting mechanism is TBD.

### Alternative: one contract per asset

One L2 token per ERC20 with `(portal, asset)` committed as contract immutables.
Notes carry no `EthAddress` — one field less DA per note — and each token presents the standard single-asset interface.

No asset needs a deployment or an initialization: a class with no public functions needs no registration, and an instance with no initializer needs no constructor call.
The address preimage's `immutables_hash` binds `(portal, asset)`; private functions load the values from a capsule and constrain them against it.
Committing only `(portal, asset)` keeps the address a canonical function of the asset — name, symbol and decimals stay on L1 where they are the source of truth, and reach wallets through utility functions.
Such an instance is permanently unupgradeable, since scheduling a class update requires a published instance calling itself from a public function.

What this costs:

- **Signer registration moves out.** It is the token's only public function. A canonical registrar shared by the deployment takes it: one L1→L2 registration message per signer rather than one per asset, and note validation reads the registrar's approved-signer state.
- **The L1 Portal names a single L2 address** — The L1 portal would not have a mapping from erc20 address to l2 token address. This means that on L1 upon when refunding or withdrawing we would need to constrain that the erc20 l1 address is in the l2 address preimage. This is not a problem for refund flows since there we already have custom noir circuits that could do this but it's a problem for withdrawals (see [Binding an erc20 address to its L2 token](#binding-an-erc20-address-to-its-l2-token)). This also means that deposits would be done to this one signer registrar portal contruct but the deposit message itself would be then consumed by a different l2 portal. This is not a problem implementatin-wise but it breaks the mental model of 1 l1 portal per l2 portal.
- **The enclave binds one token address per signature.** Serving N assets means N addresses to check against the pinned class id, and a transaction spanning k assets needs k signatures rather than one.
- **Note discovery scales with the number of registered instances**, each of which needs its capsules seeded client-side. Adding the instance to PXE should not be problem as we can put the erc20 address into the SIPANote.

#### Binding an erc20 address to its L2 token

With one token per asset the Portal must know that the L2 contract on the other end of a withdrawal is the canonical token for the asset the message names. The protocol gives it no way to tell.

An L2→L1 message is `{sender: {actor, version}, recipient: {actor, chainId}, content}`, and the rollup proof attests only `sender.actor` — the address. `content` is whatever the emitting contract passed to `message_portal`, so putting the class id there proves nothing: a contract of any class can name the accepted class id and any asset, and Outbox membership still passes. The address does commit to the class id and the immutables, but through a derivation ending in a Grumpkin scalar multiplication. No Ethereum precompile covers Grumpkin, so recomputing an L2 address on L1 is infeasible without a noir circuit.

Solving this efficiently for withdrawals need a protocol change: **the private kernel should inject the calling contract's class id into the L2→L1 message preimage** alongside `sender.actor`. The kernel already derives that class id and constrains it against the address so doing this change should be trivial.

Absent that, the check has to be bought elsewhere:

- **A canonical hub.** One L2 contract owns both message legs. It reads the caller's class id from `get_contract_instance(msg_sender)` — constrained, since the returned preimage is asserted to hash to the caller's address — checks it against the pinned class id and the immutables against `(portal, asset)`, then emits the message itself. The Portal keeps a single hardcoded L2 address. Costs one extra kernel iteration per operation.
- **A registration proof.** A permissionless one-shot `registerAsset(asset, l2Token, proof)`, verified by a bb-generated verifier whose circuit derives the address natively, caching `asset => l2Token` on L1. Costs a circuit and one L1 transaction per asset.

## Implementation notes

### Pool-Portal merge

The Portal supports multiple assets in one contract — a per-asset portal cannot generalize to arbitrary ERC20s (nobody deploys a new portal for a random token).
The Pool-Portal separation existed to ease operations when each asset had its own portal; with one multi-asset Portal that motivation is gone, and the Pool's total control over Portal assets via `release` made the separation thin to begin with.
Hence the two are merged: the Portal holds the funds and exposes the processing entry points directly.

### Plain withdrawals

Plain withdrawals are just `withdraw_and_execute` through a canonical **payout executor**: payload is `(recipient, relayerTip)`.
The executor pays `relayerTip` to the relayer-named recipient and transfers the remainder to `recipient`.
Self-relay is `relayerTip = 0` and calling `Portal::withdraw_and_execute` directly.

### Token compatibility

"Any ERC20 out of the box" means the Portal must handle some strange tokens:

- Fee-on-transfer tokens. Some tokens like USDT or PAXG can have fee on transfer enabled, so deposits measure the Portal's real balance delta.
- The standard USDT quirks: missing return values, non-zero → non-zero `approve` reverts.

Rebasing tokens are unsupported; a user who deposits one bears the loss.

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
function relay(FinalizeArgs calldata _args, IERC20 _asset, address _tipRecipient, uint256 _minTip) external {
  uint256 balanceBefore = _asset.balanceOf(_tipRecipient);
  PORTAL.finalize(_args);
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
- **Multi-asset input.** One message carries one `(asset, amount)`. Multi-asset _output_ is an executor redepositing several ERC20s; combining several _input_ assets into one action would need multiple messages finalised in one transaction feeding an accumulating executor, which nothing here specifies.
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
3. otherwise pays `relayerTip` to the relayer-named recipient, deploys the order escrow contract at a CREATE2 address salted by the payload hash, and moves the entire remaining `_asset` balance into it — the executor itself holds nothing between calls, so the sweep carries exactly this withdrawal's funds and nothing else,
4. the order escrow contract approves the vault relayer and pre-signs the order it owns: sell its whole balance for at least `minBuyAmount` of `buyToken`, fill-or-kill, expiring at `validTo`, `feeAmount = 0` (the orderbook accepts only zero-fee orders; solvers take their fee from surplus),
5. at this point cow.swap notices the order as no longer pending and we are waiting for the solvers to do their thing and settle the order.

Note 1: If the offchain order was never posted to the orderbook — the app crashed, or the wallet never implemented it — anyone can still post it after the relay has landed as all the info is onchain.
Note 2: Identical payloads share a salt: a byte-identical duplicate withdrawal finds the address occupied and can only settle through the late-relay refund, so wallets keep every payload unique (e.g. a fresh `appData`).
Note 3: There is no `minGas` here: the only branch in `execute` keys on `validTo`, never on gas, so an undergassed placement reverts as a whole and the message stays pending — gas starvation cannot force a cheaper path.

### Settlement or refund

Exactly one of two things happens to an order contract's escrow:

- **A solver fills the order** before `validTo`: the vault relayer pulls the sell tokens and settlement pays the buy tokens directly to `receiver`; neither the executor nor the Portal is involved. `receiver` is a bare L1 address (here we could have the user query our resolver and get a SIPA - this would give us a re-deposit with the current infra. Cool!).
- **The order expires unfilled**: anyone calls `refund()` on the order contract, which clears the pre-signature, pays `refundTip` to the caller, and refunds the remainder. Settlement enforces `validTo` on-chain, so a refund can never race a fill. How to integrate this into some relayer network is not important now and is a TBD.
