# FPC Funding — Detailed Design

Parent documents: `design-doc-skimming.md` (decisions; wins all conflicts) and `requirements-skimming.md` (requirements). This document builds on the parent design doc. It does not change any decision made there. It fleshes out the mechanisms, interfaces, and code paths needed to implement it.

Decisions inherited unchanged from the parent design doc:

- A constant $0.25 FPC funding fee (in the portal token, BOLD, 18 decimals: `25e16`) is skimmed on deposits and on both withdrawal paths. Refund paths do not skim.
- The skimmed fees accumulate in a new `FPCFunder` contract at `l1-contracts/src/periphery/`.
- `FPCFunder.swapToFeeJuiceAndDeposit()` is permissionless: it pays the caller a bounty, swaps the remaining BOLD to AZTEC through Uniswap v4 (UniversalRouter, multi-hop — there is no direct BOLD/AZTEC pool), and deposits the AZTEC to the L2 FPC through the canonical Fee Juice Portal.
- Bounty: floor 1% of the FPCFunder BOLD balance, cap 20%, linear ramp from floor to cap over 2 hours since the last successful call.
- Relayer gains a new `fpc_funding/` module (`submitter.ts`, `profitability.ts`, `fpc_funding_relayer.ts`) that races for the bounty. Profitability pricing (ETH, BOLD) is TS-side (Chainlink over RPC), never on-chain.
- Env registry: `deployment_env_manifest.ts` gains an `fpcFunder` address; `fund_subsidies.ts` gains a `FPCFunder` entry.
- L2 FPC gains a self-claim of Fee Juice; the ZK.money frontend auto-triggers the claim when the FPC balance is low.

# Interfaces

## IFPCFunder (new, `l1-contracts/src/periphery/interfaces/IFPCFunder.sol`)

```solidity
interface IFPCFunder {
  struct SwapArgs {
    /// Multi-hop route from BOLD to AZTEC. Hops only; the input currency is always BOLD.
    PathKey[] path;
    /// Overall output floor for the swap, in AZTEC. Must be >= the on-chain floor (see Technical design).
    uint128 amountOutMinimum;
    /// Fail-fast floor for the caller: revert before any expensive work when the bounty is below this.
    uint256 minBounty;
  }

  event SwapAndDeposit(address indexed caller, uint256 bounty, uint256 swappedIn, uint256 aztecOut, uint256 messageIndex);
  event MinAztecPerBoldSet(uint256 rate);

  /// Current bounty in BOLD for a call that lands now. View; relayers poll this.
  function getBounty() external view returns (uint256);

  /// Current bounty percentage in bps (100 = floor, 2000 = cap), a pure function of time since last call.
  function currentBountyBps() external view returns (uint256);

  /// Pay bounty to caller, swap the remaining BOLD balance to AZTEC, deposit to the L2 FPC as Fee Juice.
  function swapToFeeJuiceAndDeposit(SwapArgs calldata args) external returns (uint256 bounty, uint256 aztecOut);

  /// Owner-set slippage anchor: minimum AZTEC out per 1e18 BOLD in. 0 disables the floor.
  function setMinAztecPerBold(uint256 rate) external;
}
```

## OxidePortal (modified, `l1-contracts/src/core/OxidePortal.sol`)

No public function signature changes. One constructor parameter is added and one immutable:

```solidity
address public immutable FPC_FUNDER;        // new constructor param; address(0) disables skimming
uint256 constant FPC_FUNDING_FEE = 25e16;   // $0.25 in 18-decimal portal token
```

Functions that now skim (interfaces unchanged):

- `deposit(bytes32 _recipientCommitment, uint256 _amount)` — skims before the L1→L2 message is built; the message credits `_amount - FPC_FUNDING_FEE`.
- `withdraw(WithdrawArgs)` and `processWithdrawal(bytes)` — both run through `_runWithdraw`, which skims once: `recipientAmount = amount - processorTip - proverTip - FPC_FUNDING_FEE`.

Functions that do not skim: `refundFrozenNotes`, `refundFrozenDeposit`, `refundUnprocessedDeposit` (all `$frozen`-gated; the L2 FPC serves no purpose post-freeze).

New errors in `l1-contracts/src/core/lib/Errors.sol`:

- `OxidePortal__DepositBelowFpcFee()` — deposit amount does not exceed the fee.
- `OxidePortal__WithdrawalBelowFpcFee()` — amount minus tips does not exceed the fee.

New errors in `l1-contracts/src/periphery/Errors.sol` (FPCFunder):

- `FPCFunder__EmptyPool()`, `FPCFunder__BountyBelowMin(uint256 bounty, uint256 minBounty)`, `FPCFunder__OutputBelowFloor(uint256 given, uint256 floor)`, `FPCFunder__EmptyPath()`.

## Relayer (new, `yarn-project/oxide-relayer/src/fpc_funding/`)

```ts
// profitability.ts
/** BOLD amount the caller would receive right now; a view call to FPCFunder.getBounty(). */
export function estimateBounty(client: ViemPublicClient, fpcFunder: EthAddress): Promise<bigint>;
/** True when bountyValue - gasCostValue >= minProfit. All args are USD-denominated (1e18 fixed point). */
export function evaluateProfit(bountyValue: bigint, gasCostValue: bigint, minProfit: bigint): boolean;

// submitter.ts
export interface FpcFundingSubmitterConfig {
  publicClient: ViemPublicClient;
  l1TxUtils: QueuedL1TxUtils;
  fpcFunder: EthAddress;
  quoter: EthAddress;                 // IV4Quoter
  intermediates: EthAddress[];        // candidate mid-hop currencies (WETH, USDC)
  ethUsdFeed: EthAddress;             // Chainlink, read via eth_call from TS — never on-chain
  boldUsdFeed?: EthAddress;           // optional; BOLD treated as $1 when absent
  minProfitUsd: bigint;               // 1e18 fixed point
  slippageBps: number;
}
export class FpcFundingSubmitter {
  /** Quote best route, estimate gas, decide profitability, and submit swapToFeeJuiceAndDeposit when profitable. */
  runOnce(): Promise<void>;
}

// fpc_funding_relayer.ts — workalike of DepositRelayer
export class FPCFundingRelayer {
  static create(config: FpcFundingRelayerConfig): FPCFundingRelayer;
  start(): void;    // RunningPromise poll loop, default 30s
  stop(): Promise<void>;
}
```

## Env registry

- `deployment_env_manifest.ts`: `fpcFunder: EthAddress` (zero when not provisioned), parsed with the existing `parseAddressOrZero` pattern.
- `fund_subsidies.ts`: `FPCFunder` joins the monitored managers list. It is balance-monitored only (report-only): it is user-fee funded by design and is never topped up by Labs (the legal constraint that motivates this whole design).

## L2 FPC (obsidion-wallet, `packages/contracts/contracts/fee_paying/claim_fpc/`)

```noir
/// Claim a pending Fee Juice deposit from L1 into this FPC's Fee Juice balance.
/// Anyone may call: the message recipient is this contract and the claim secret is the public constant,
/// so the caller can redirect nothing.
#[external("private")]
fn claim_fee_juice(amount: u128, message_leaf_index: Field)
```

## ZK.money frontend (obsidion-wallet)

```ts
// sdk: feePaymentMethod/fpcTopUp.ts
/** Read the FPC's Fee Juice balance and compare against the threshold. */
export function isFpcBalanceLow(node: AztecNode, fpc: AztecAddress, thresholdFj: bigint): Promise<boolean>;
/** Find the oldest unclaimed FeeJuicePortal deposit addressed to the FPC (L1 log scan via viem). */
export function findPendingFeeJuiceDeposit(l1: PublicClient, feeJuicePortal: EthAddress, fpc: AztecAddress):
  Promise<{ amount: bigint; leafIndex: bigint } | undefined>;
/** Build the sponsored claim transaction (FPC sponsors its own top-up). */
export function buildFpcTopUpTx(...): Promise<TxRequest>;
```

## External interfaces consumed (reference)

Unchanged from the parent design doc's appendix: `IUniversalRouter.execute(commands, inputs, deadline)`; `IV4Quoter.quoteExactInput(params) → (amountOut, gasEstimate)` (off-chain only); `IFeeJuicePortal.depositToAztecPublic(to, amount, secretHash) → (key, index)`; `PathKey`, `ExactInputParams`, `Actions` opcodes (`SWAP_EXACT_IN`, `SETTLE_ALL`, `TAKE_ALL`); TS-side `V4Planner`/`Trade`/`encodeRouteToPath`.

# Technical design

## Portal skim mechanics

**Deposit.** The skim happens before the message content hash is computed, so L2 is credited net of fee and L1 escrow stays exactly equal to future L2 claims:

1. `require(_amount > FPC_FUNDING_FEE)` (else `OxidePortal__DepositBelowFpcFee`). The ZK.money UI blocks below-fee deposits earlier; the contract guard is authoritative.
2. `_markUsage(_amount)` stays on the gross amount (caps semantics unchanged — the cap bounds funds entering the system).
3. Transfer the full `_amount` in from the caller; transfer `FPC_FUNDING_FEE` out to `FPC_FUNDER`.
4. `contentHash` and the `Deposit` event use `_amount - FPC_FUNDING_FEE`.

**Withdrawal.** Both entrypoints (`withdraw`, `processWithdrawal`) already share `_runWithdraw`; the skim lands there once:

1. `require(amount - processorTip - proverTip > FPC_FUNDING_FEE)` (else `OxidePortal__WithdrawalBelowFpcFee`).
2. `recipientAmount = amount - processorTip - proverTip - FPC_FUNDING_FEE`; transfer `FPC_FUNDING_FEE` to `FPC_FUNDER`, then `recipientAmount` to the recipient. Tip accounting is unchanged.

A withdrawal submitted on L2 pre-freeze and finalized post-freeze still pays the fee (parent Q&A note 1 — accepted).

`FPC_FUNDER == address(0)` disables skimming entirely (both guards and both transfers). This mirrors the `rate = 0` Caps precedent: deployment environments that do not provision the funding mechanism (sandbox, fork tests) deploy with zero and behave exactly as today. Mainnet deploys with a real funder.

## FPCFunder internals

Immutables (all constructor-set; the contract has no upgrade path, matching every other Oxide contract): `BOLD`, `AZTEC`, `ROUTER` (UniversalRouter), `QUOTER` is not stored (off-chain only), `FEE_JUICE_PORTAL`, `L2_FPC` (bytes32 recipient), `PERMIT2` if required by the router deployment. Constructor sets standing max approvals: BOLD to the router path and AZTEC to the Fee Juice Portal, so per-call approval writes are avoided.

**Rollup pinning (parent Q2 resolved):** the funder pins one `FEE_JUICE_PORTAL` and one `L2_FPC` immutably, consistent with the portal's own immutability philosophy. A rollup migration means deploying a new FPCFunder and (because the portal pins the funder address immutably too) a new portal — which a migration requires anyway.

**Bounty math.** `$lastCallTimestamp` initialized at deploy. With `dt = block.timestamp - $lastCallTimestamp`:

```
bps(dt)  = min(2000, 100 + (2000 - 100) * dt / 7200)          // 1% floor -> 20% cap, linear over 2h
bounty   = balance * bps(dt) / 10_000
```

The floor means the pool is instantly worth calling after a deposit burst (no dead zone); the cap bounds what a single delayed sweep can take (a relayer outage does not let the first caller back drain the pool). Constants: `BOUNTY_FLOOR_BPS = 100`, `BOUNTY_CAP_BPS = 2000`, `BOUNTY_RAMP_SECONDS = 7200`.

**`swapToFeeJuiceAndDeposit` order of operations (fail-fast first, checks-effects-interactions):**

1. `require(args.path.length > 0)` (else `FPCFunder__EmptyPath`); `balance = BOLD.balanceOf(this)`; revert `FPCFunder__EmptyPool` when zero.
2. `bounty = balance * bps / 10_000`; revert `FPCFunder__BountyBelowMin` when `bounty < args.minBounty`. These two checks cost a few thousand gas, so a front-run relayer loses almost nothing (parent note 3).
3. Slippage floor: `floor = (balance - bounty) * $minAztecPerBold / 1e18`; revert `FPCFunder__OutputBelowFloor` when `args.amountOutMinimum < floor`. See "Swap safety" below.
4. Effects: `$lastCallTimestamp = block.timestamp`.
5. Pay `bounty` (BOLD) to `msg.sender`.
6. Swap `balance - bounty` BOLD → AZTEC through the router. The contract builds `commands`/`inputs` itself from `args.path` — callers can never supply raw router commands. Actions: `SWAP_EXACT_IN` (`ExactInputParams{ currencyIn: BOLD, path: args.path, minHopPriceX36: zeros, amountIn: balance - bounty, amountOutMinimum: args.amountOutMinimum }`), `SETTLE_ALL(BOLD, amountIn)`, `TAKE_ALL(AZTEC, amountOutMinimum)`. `TAKE_ALL` pays the router's locker — this contract.
7. `aztecOut = AZTEC.balanceOf(this) delta`; deposit the full `aztecOut` via `FEE_JUICE_PORTAL.depositToAztecPublic(L2_FPC, aztecOut, CONSTANT_SECRET_HASH)`.
8. Emit `SwapAndDeposit`.

**Constant claim secret.** The Fee Juice deposit uses the Oxide constant-secret pattern (`PORTAL_CONSTANT_SECRET = 0`, hash per `oxide_lib` `compute_secret_hash`): the L1→L2 message is claimable by anyone, but only to the fixed `L2_FPC` recipient bound in the message content. This is what makes the L2 FPC self-claim (and the frontend auto-trigger) permissionless.

**Swap safety (sandwich/MEV).** The caller is untrusted and chooses `amountOutMinimum`, so a bare caller-chosen floor would allow a sandwiching caller to extract nearly the whole swap. Protection is a governance-anchored floor, mirroring the `WithdrawalSubsidyManager.setPricing` precedent (owner-set economics, immutable logic): the owner sets `$minAztecPerBold` (AZTEC-out per 1e18 BOLD-in), and the contract requires `amountOutMinimum >= (balance - bounty) * rate / 1e18`. The owner key can only tighten or loosen this one number; it can never move funds, change recipients, or pause the contract. Rate `0` disables the floor (pre-configuration state; acceptable only while pool balances are trivial). A stale-high rate fails swaps closed (funds sit and accrue until the rate is corrected); a stale-low rate under-protects by the gap only. Chainlink is deliberately not consulted on-chain (parent decision), and no AZTEC feed exists regardless.

**Reentrancy.** `$lastCallTimestamp` is written before any external interaction. BOLD/AZTEC are standard ERC20s (no hooks) and the router/portal are trusted infrastructure; CEI ordering still holds throughout.

## Relayer

`FPCFundingRelayer` follows `DepositRelayer` exactly: a `RunningPromise` loop (default 30s), config from CLI/env with the same `resolveSubsidyManager`-style address resolution (`--fpc-funder` / `OXIDE_RELAYER_FPC_FUNDER` / manifest `fpcFunder`), opt-in mode flag alongside the existing modes. Each tick, `submitter.runOnce()`:

1. `estimateBounty()` — one `eth_call`. Zero/low bounty ends the tick early (cheap idle).
2. Route discovery: for each configured intermediate (WETH, USDC), check both v4 pools exist, `IV4Quoter.quoteExactInput` via `simulateContract` (returns `amountOut` and `gasEstimate`), pick the best output.
3. `estimateContractGas` on the real `swapToFeeJuiceAndDeposit` call; price gas in USD with the Chainlink ETH/USD feed read TS-side; price the bounty in USD (BOLD ≈ $1, optional BOLD feed).
4. `evaluateProfit(bountyValue, gasCostValue, minProfitUsd)`; when true, submit through `l1TxUtils` with `minBounty` set to the profitability breakeven so a lost race reverts in the fail-fast check.

The existing `price_oracle.ts` identity-placeholder oracle is not reused here: this module prices in USD terms directly (the DD's `submitter` responsibility), and the existing `assertProfitGateSupported` fail-closed pattern is copied — profit-gated submission with no feed configured refuses to start.

## Deploy + env registry

- `DeployOxide.s.sol`: env-gated (`OXIDE_FPC_FUNDER_ENABLED`) deployment of `FPCFunder` before the portal (router, Fee Juice Portal, AZTEC, L2 FPC recipient, owner from env); the portal constructor receives the funder address, or `address(0)` when disabled.
- `deployment_env_manifest.ts` publishes `fpcFunder` (zero when disabled), and `fund_subsidies.ts` reports its BOLD balance next to the subsidy managers (report-only; never funded by Labs).

## L2 FPC self-claim + frontend trigger

`claim_fee_juice(amount, message_leaf_index)` on the FPC calls the canonical protocol `FeeJuice.claim(fpc_address, amount, secret = 0, message_leaf_index)`. The claim is private and enqueues `FeeJuice._increase_public_balance(fpc, amount)` — the protocol-contract public call already on the setup allowlist (parent question 3 confirmed: the FPC self-claims exactly as any user claims). The function takes no authorization: recipient and secret are fixed, so a griefing caller can only pay gas to top the FPC up.

Frontend flow (sponsored-op preflight): before building any FPC-sponsored transaction, the wallet reads the FPC's Fee Juice balance; when below threshold, it scans the Fee Juice Portal's `DepositToAztecPublic` logs for the oldest unclaimed message addressed to the FPC and prepends a sponsored `claim_fee_juice` transaction. Claim-size viability (parent question): claims are never dust because each L1 deposit carries the funder's entire accumulated pool minus bounty (tens to hundreds of dollars), orders of magnitude above L2 claim gas.

Threshold: claim when balance < ~20× the observed per-tx sponsorship cost, giving the claim transaction runway to land before the FPC actually runs dry.

## Gas model impacts (parent question 2)

The skim adds one ERC20 transfer (± one cold account touch) to `deposit` and `_runWithdraw`: roughly 25–50k gas each. Affected measured constants need re-measurement after implementation: `CHEAPEST_SIPA_SWEEP_GAS` (oxide_lib `constants.nr`), `opGas_withdraw` and the per-item/batch values in `l1-contracts/config/oxide_subsidy_gas_model.json` (regenerate via `measure_gas_models.mjs` / `measure_subsidy_coverage.mjs`). Relayer/subsidy pricing then picks the new values up mechanically. This re-measurement is part of the implementation, not a follow-up.

## Testing

- Forge: bounty ramp math at floor/cap/boundaries; fail-fast ordering (empty pool, minBounty, floor); skim on deposit credits net amount in the message and event; skim on both withdrawal paths; below-fee reverts; refund paths unchanged; zero-funder portal behaves exactly as before (regression suite passes unmodified semantics); mocked router/Fee Juice Portal for the swap+deposit leg; owner-only rate setter.
- TS: profitability unit tests (bounty/gas/minProfit matrix); submitter route-selection with mocked quoter; relayer loop no-op on zero bounty.

## Security considerations

- **Sandwich bounds:** worst case with a configured rate floor is the configured band below fair price on one pool cycle (tens of dollars at expected accrual); with rate 0 (unconfigured) the swap output is caller-protected only — acceptable strictly pre-launch.
- **Bounty race front-running:** by design; losers revert at step 2 for minimal gas.
- **Skim griefing:** dust deposits cannot drain anything — deposits below the fee revert, and the fee is a constant credit to the funder.
- **Owner powers:** exactly one knob (`setMinAztecPerBold`); no pause, no sweep, no recipient change, no upgrade.
- **Router compromise:** the standing BOLD approval is bounded by pool balance (small by design); AZTEC approval is spent in the same transaction it is earned.
- **FPC drain despite mechanism** (parent note 4): unchanged — if sponsored transfers far exceed the modeled ~80-per-deposit ratio, the FPC empties and sponsorship halts until deposits/withdrawals refill the funder; Labs never tops up.
