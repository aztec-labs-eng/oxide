# Withdraw-and-Execute: Executor Approach

An alternative shape for [withdraw-and-execute](./withdraw_and_execute.md) in which the L2→L1 message commits to an arbitrary L1 call instead of a CREATE2 deployment. The committed call runs through a stateless **executor** contract the message names; anything the CREATE2 model expresses — including deploying a contract, via any factory — is expressible as calldata, so deployment stops being protocol surface.

The protocol has no gas field: gas policy (such as `minGas`) lives in the user payload, which the message commits to only through `calldataHash`. A relayer bounds its own worst-case cost through the transaction gas limit it sets, and private submission makes a reverting attempt free. The Portal has no processor-tip concept: the relayer tip lives in the user payload, and the relayer guarantees its own payment through atomic private submission (see [Relayer compensation](#relayer-compensation)).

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
- `target` — the address the executor calls,
- `calldataHash` — hash of the user payload, using the protocol's truncated-sha256 convention (`sha256_to_field` in aztec-nr, `Hash.sha256ToField` on L1) so it fits a single BN254 field on L2.

The payload itself is broadcasted on L2 to the relayer network; the Portal recomputes `calldataHash` against the supplied bytes and rejects any mismatch.

> The message carries no fallback recipient, deadline, or gas budget — all of those live in the user payload and are enforced by the executor (see [Why `minGas` is needed](#why-mingas-is-needed)).

---

## Portal processing

At finalisation the Portal runs the usual withdrawal processing and then:
1. transfers `amount − proverTip` to the message-committed `executor`,
2. calls it, forwarding all remaining gas:

```solidity
interface IExecutor {
  function execute(IERC20 _asset, address _target, bytes calldata _userPayload, bytes calldata _relayerPayload) external;
}

// in the Portal:
IExecutor(executor).execute(asset, target, userPayload, relayerPayload);
```

`_asset` tells the executor what it received and must sweep; `_target` and `_userPayload` come straight from the message. `_relayerPayload` is supplied by the relayer and forwarded uninterpreted — the Portal has no notion of what it encodes (see [Relayer compensation](#relayer-compensation) for its purpose).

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
    target: EthAddress,
    calldata_hash: Field, // sha256_to_field of the payload, computed off-circuit by the wallet
    amount: u128,
    prover_tip: u128,
    authwit_nonce: Field,
)
```


### Why the contract takes the hash, not the payload

Noir has no dynamically sized types: every array length is a compile-time constant, and `BoundedVec<u8, MAX>` only gives a runtime length under a compile-time cap. So "arbitrary-length bytes" as a function argument does not exist. It is also unnecessary:

- The hash *is* the user's intent — the user authorizes it via the authwit/entrypoint, so there is nothing for the circuit to verify. Constraining `calldata_hash == sha256_to_field(payload)` in-circuit would only burn constraints (hashing arbitrary-size input is expensive in Noir) to check a value against itself.
- The Portal is the party that enforces `Hash.sha256ToField(payload) == calldataHash` at finalisation, where hashing is a cheap precompile call.

### Broadcasting the payload

For the relayer to act, the payload bytes must reach the relayer network. Extending the current withdrawal broadcast log to carry them means picking a compile-time `MAX_PAYLOAD_LEN` and paying DA for it; per-tx log capacity bounds how large that cap can be. Payloads above the cap would have to be delivered offchain.

The L2 token is not concerned with broadcasting: users call `withdraw_and_execute` in a `BatchCall` together with a broadcast call.
This costs an extra kernel iteration, paid for by not baking a payload cap into the token.

The exact broadcasting mechanism is TBD.

## Implementation notes

### Pool-Portal merge

The Portal supports multiple assets in one contract — a per-asset portal cannot generalize to arbitrary ERC20s (nobody deploys a new portal for a random token).
The Pool-Portal separation existed to ease operations when each asset had its own portal; with one multi-asset Portal that motivation is gone, and the Pool's total control over Portal assets via `release` made the separation thin to begin with.
Hence the two are merged: the Portal holds the funds and exposes the processing entry points directly.

### Plain withdrawals

Plain withdrawals are just `withdraw_and_execute` through a canonical **payout executor**: payload is `(recipient, relayerTip)`, `target` unused.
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

The floor guards the gas *delivered to `target`*, so it sits immediately before that call.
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
