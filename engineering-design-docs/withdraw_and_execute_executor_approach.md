# Withdraw-and-Execute: Executor Approach

An alternative shape for [withdraw-and-execute](./withdraw_and_execute.md) in which the L2→L1 message commits to an arbitrary L1 call instead of a CREATE2 deployment. The committed call runs through a stateless **executor** contract the message names; anything the CREATE2 model expresses — including deploying a contract, via any factory — is expressible as calldata, so deployment stops being protocol surface.

The message commits no gas budgets: a relayer bounds its own worst-case cost through the transaction gas limit it sets, and private submission makes a reverting attempt free. The Portal has no processor-tip concept: the relayer fee lives in the user payload, and the relayer guarantees its own payment through atomic private submission (see [Relayer compensation](#relayer-compensation)).

# Design philosophy

The purpose of this system is to make it possible for Aztec to be the privacy layer of Ethereum.
This means that we need to achieve:
- arbitrary intent can be executed using this system,
- just like on Ethereum there are no whitelists and other related operational hassle, any standard ERC20 (i.e. non-rebasing token) can work with the system out of the box,
- the portal is the contract that holds all the funds and since danger always lies in complexity whatever can be pushed out of it will be pushed out of it (if practical, e.g. portal will not be processor/relayer subsidy aware)

> Moving complexity to the periphery not only gives us security but it also gives us the ability to safely explore the desing space in between releases.
> With this in mind broadcasting and executor are not enshrined and not considered in the core spec.

### Note on the current Pool-Portal separation

We want to support multiple assets in one portal as otherwise the system could not be fully generalized (who will go through the hassle of deploying new portal for some random ERC20?).

As far as I am aware the motivation for the Pool-Portal separation was that we planned on keeping one portal per asset and having these separted then made it easier operation-wise for processors, provers etc.
Given that this is no longer the case I would merge these 2.
The separation was even originally not that great as the Pool had a total control over Portal assets via the release function which made the separation a bit fake.

---

## New executor contract

The Portal must never be the `msg.sender` from which committed code runs, as that would endanger the funds the Portal holds. The withdrawn funds are handed to the executor and the execution happens from there.

The executor is a neutral contract with no privileged relationship with the Portal.

Related notes
1. The portal is not subsidy aware as any subsidy can be handled by the executor,
2. the executor should also handle recovery in case the relevant operation reverts. (Full executor design is not a concern of this spec),
3. the relayer needs no understanding of the executor: profitability comes from simulation, payment safety from an assertion wrapper (see [Relayer compensation](#relayer-compensation)).

## Message

The L2→L1 message hash folds in the standard withdrawal fields — `amount`, `proverTip`, `randomness` — alongside:

- `asset` - the asset we are withdrawing,
- `executor` — the executor contract the Portal hands the funds to and calls,
- `target` — the address the executor calls.
- `calldataHash` — hash of the user payload, using the protocol's truncated-sha256 convention (`sha256_to_field` in aztec-nr, `Hash.sha256ToField` on L1) so it fits a single BN254 field on L2.

The payload itself is broadcasted on L2 to the relayer network; the Portal recomputes `calldataHash` against the supplied bytes and rejects any mismatch.

> Note that unlike in the previous spec there is no fallbackRecipient, deadline, or gas budget here as all of them can be implemented in the executor (see [Why `minGas` is needed](#why-mingas-is-needed)).

---

## Portal processing

At finalisation the Portal runs the usual processing it does now and then:
1. transfers `amount − proverTip` to the message-committed `executor`,
2. calls it, forwarding all remaining gas:

```solidity
interface IExecutor {
  function execute(IERC20 _asset, address _target, bytes calldata _userPayload, bytes calldata _relayerPayload) external;
}

// in the Portal:
IExecutor(executor).execute(asset, target, userPayload, relayerPayload);
```

`_asset` tells the executor what it received and must sweep; `_target` and `_userPayload` come straight from the message. `_relayerPayload` is supplied by the relayer and forwarded uninterpreted — the Portal has no notion of what it encodes (see [Relayer compensation](#relayer-compensation) for what's its purpose)

If the executor call reverts, the Portal reverts the whole transaction and the message stays pending.
Fallback mechanism is up to the executor to handle.

## Relayer compensation

The Portal knows nothing about relayer fees.
The user payload commits a fee amount; the executor pays it to a recipient the relayer names in `_relayerPayload`.
How the fee interacts with recovery is executor design,.

Relayers will use Flashbots Protect to protect themselves against paying for reverting transactions since they can't have a guarantee of them being first to relay.
The relayer will call the Portal through a thin wrapper contract and then `require` the fee recipient's asset-balance delta ≥ the expected fee, else revert.
With this pattern the relayer can treat the executor and payload as a black box.

Revert protection is also what bounds the relayer's execution cost: the relayer prices the job by simulation and sets the transaction gas limit accordingly. If execution grows past that at inclusion time, the transaction runs out of gas, reverts, and is dropped unpaid — so a successful relay never costs more than the gas limit the relayer chose.

Limits of this infrastructure, accepted for the MVP:

- Ethereum mainnet (and Sepolia) only; revert protection is builder policy, not consensus — a reverting transaction can still land in rare cases (e.g. reorgs).
- The private flow trusts builders not to leak or front-run it.

---

## L2 token contract

In this model the L2 token would support multiple assets and a note would carry the `ETHAddress` of the L1 asset it corresponds to.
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

Since doing this right feels tricky I would not concern the L2 token with it and I would expect users to call `withdraw_and_execute` in a `BatchCall` with broadcast.
This adds an extra kernel iteration which is sad but I think the flexibility here is very valuable so I think it's a good tradeoff.

How to exactly implement the braodcasting here is a TBD.

## Implementation notes

### Token compatibility

"Any ERC20 out of the box" means that we should have the portal handle some strange tokens:
- Fee-on-transfer tokens. Some tokens like USDT or PAXG can have fee on transfer enabled which means that on deposit we should be measuring real balance delta of the portal.
- The standard USDT quirks: Missing return values, Non-zero → non-zero `approve` reverts

Rebasing tokens are unsupported.
If the user deposits rebasing token into the portal then RIP.

### Reentrancy

We will need to have fancy re-entrancy guards in the portal becuase we will want to prevent re-entry to `withdraw` but we will want to allow re-deposit.
Note that checks-effects-interactions will not be sufficient here even though we emit a nullifier at the beginning of `withdraw` because we want to prevent re-entry to the executor before a message is processed.

---

# Periphery: example executor and thin relayer wrapper

Neither contract below is enshrined — they only illustrate one way to fill the roles the spec leaves open.
Having this section here as a complete example makes it possible to evaluate viability of the core stuff.

## Example executor

The user payload is an ABI-encoded struct the executor defines; the Portal never inspects it:

```solidity
struct UserPayload {
  bytes callData;                       // forwarded to target
  uint128 fee;                          // paid to the relayer-named recipient on successful execution
  uint128 fallbackFee;                  // paid instead of `fee` on any fallback path
  bytes32 fallbackRecipientCommitment;  // fallback funds are redeposited into the Portal under this commitment
  address postFreezeFallbackRecipient;  // receives fallback funds directly when the Portal is frozen
  uint256 deadline;                     // after this timestamp the action is skipped
  uint256 minGas;                       // minimum gas guaranteed to the target call
}
```

`_relayerPayload` is just the fee recipient address. `execute` then:

1. decodes both payloads,
2. if `block.timestamp > deadline`, pays `fallbackFee` to the fee recipient, falls back with the remaining balance and returns,
3. approves `target` for the remaining balance, then — reverting unless `gasleft() · 63/64 ≥ minGas` — calls `target` with `callData`, forwarding `minGas`,
4. if the call succeeded, pays `fee` to the fee recipient and falls back with any leftover; if it reverted, pays `fallbackFee` and falls back with everything.

"Falling back" means redepositing the funds into the Portal under `fallbackRecipientCommitment`; if the Portal is frozen, the funds are transferred to `postFreezeFallbackRecipient` instead.

The executor holds no state between calls and has no owner; a bad executor can only lose the funds of the messages that named it.

### Why the fee is path-dependent

A flat fee could make waiting out the deadline or somehow trying to revert the underlying call rational.
The profit relayer gets from relaying should be lower when we end up on the fallback path.

### Why `minGas` is needed

Relaying is permissionless and the executor has a fallback path.
Without a floor, anyone could relay with just enough gas that the `target` call fails, forcing the fallback redeposit — the message is consumed and the user's intent destroyed even though it would have succeeded with honest gas.

The floor guards the gas *delivered to `target`*, so it sits immediately before that call.
EIP-150 forwards only 63/64 of the gas at a call site into the inner frame, and `execute` also spends on decoding and the approve, so `execute` reverts unless `gasleft() · 63/64 ≥ minGas` and then forwards `minGas`.

## Thin relayer wrapper

The wrapper is what makes the executor a black box to the relayer: it turns "did I get paid" into a revert condition, and Flashbots Protect turns that revert into a dropped transaction instead of a paid one.

```solidity
function relay(FinalizeArgs calldata _args, IERC20 _asset, address _feeRecipient, uint256 _minFee) external {
  uint256 balanceBefore = _asset.balanceOf(_feeRecipient);
  PORTAL.finalize(_args);
  require(_asset.balanceOf(_feeRecipient) - balanceBefore >= _minFee);
}
```

The relayer simulates the call to price it, submits it privately, and never needs to decode the user payload or know which executor implementation the message committed to. Against the example executor, a relayer targeting execution sets `_minFee` to the payload's `fee`: if state drift lands the call on a fallback path at inclusion time, only `fallbackFee` is paid, the wrapper reverts, and the transaction is dropped unpaid — the message stays pending instead of the relayer being underpaid.

# Risks and side notes

## Flasbots dependency

Biggest risk of this approach I see is the dependency on Flasbots Protect and the dependency on the builders being honest and not frontrunning all the relayers always (which would lead to death of the relayer network).
I would not worry about it now because if this became a problem we could quickly ship an executor which could give relayers revert protection by limiting gas of the call to `target` and handling the revert there.
Or alternatively we could have the relayers switch to a different provider: Flashbots Protect is not the only private-submission RPC with revert protection — MEV Blocker (CoW DAO) offers the same guarantee, and relayers can also submit directly to individual builders (e.g. Titan, beaverbuild) which accept private transactions and drop reverting ones by policy.

I also see the probability of this happening quite low.

And since it's likely that sequencers will eventually become relayers I don't think it makes sense to focus on the longevity of this too much.
This is a simple solution that should give us what we need for the forseeable future
