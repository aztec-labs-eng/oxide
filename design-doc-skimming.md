# Design Document - Funding FPC by skimming deposits and withdrawals

**Requirements discussed here.**

# Problem Statement & Executive Summary

- We have encountered legal challenges with the original plan to fund an FPC that sponsors Oxide and/or ZK.money transactions. This has led to a new requirement: any FPC explicitly sponsoring private payment app transactions must not be funded by Labs or any subsidiary.
- The solution designed here: extract FPC-funding fees on L1 from deposits and withdrawals to sponsor all L2 transfers, enabling permissionless and decentralized funding of an L2 FPC from Oxide user transactions. Extracted fees are are accumulated in a pool, and anyone can submit a transaction to swap the pool’s funds (BOLD) to AZTEC and send them to the L2 FPC via the Fee Juice Portal. First one to land the swap+deposit transaction wins a bounty. When L2 FPC balance gets low, user interactions trigger a top-up from those pending funds from L1.
- This effort should ideally be a collaboration between Alvaro and Grego.
  - **I’m pulling these numbers from thin air and need signoff from Alvaro and Grego.**
  - It will consume 5 full Alvaro workdays, assuming he isn’t meaningfully sidetracked by secrets, deployments, AWS infra, or other rabbit holes.
  - It will consume 2 full Grego workdays, assuming no meaningful distractions or rabbit holes.
- Assuming Alvaro starts on Monday, August 10th, and Grego starts on Thursday, August 13th they may finish on **Friday, August 14th in the absence of distractions and rabbit holes**. Any distractions or problems will push completion into the following week.

# Technical Changes & Considerations

- FPCFunder contract on L1 (**new contract**)
  - Will live at `l1-contracts/src/periphery/`:
    - `interfaces/IFPCFunder.sol`
    - `FPCFunder.sol`
  - Will accept tokens (BOLD) from the OxidePortal.
  - Will have a `swapToFeeJuiceAndDeposit()` function callable by anyone (Relayers in particular) to:
    - Pay bounty to caller.
    - Swap pool of token (BOLD) to AZTEC.
    - Deposit AZTEC to the L2 FPC via Fee Juice Portal.
  - **Bounty mechanism**
    - Bounty cap: 20%, bounty floor: 1% (of FPCFunder BOLD balance)
      - Somewhat **arbitrary choice**. 50% was floated first, and then Alvaro mentioned maybe it is too high.
      - If there is some Relayer bug that leads to an outage, a reasonable bounty cap prevents the first one back from draining the pool.
      - Absence of a bounty _floor_ gives you a deadzone while bounty ramps from 0. If there is a rapid influx of deposits right after `swapTo...` was called, it might make sense to incentivize a Relayer to call again it quickly. L2 activity may be about to boom.
    - Bounty increase rate: rises linearly from floor to cap over 2 hours
      - **TODO: how do we choose this time constant “2 hours”?**
      - Two options as I see it:
        - bounty increases over time (per block)
        - bounty increases per deposit/withdrawal skim
          - This option might not be great because if deposits slow down, the pool will sit there for a long time with stagnant profitability.
- OxidePortal contract on L1 (**modifications - new skimming**)
  - No interface changes.
  - New token fee will be constant $0.25 skimmed on deposits and withdrawals.
  - The following functions will now skim an additional token fee and send to FPCFunder. _Their interfaces do not change!_
    - `deposit` - called either by users performing self-deposit, or by Relayers
    - `withdraw` (via `_runWithdraw`) - called by users performing self-withdrawal
    - `processWithdrawal` (via `_runWithdraw`) - called by processors (generally Relayers)
  - The following functions **will NOT skim any fee**:
    - `refundFrozenNotes`, `refundFrozenDeposit`, `refundUnprocessedDeposit` are all gated behind `$frozen` and therefore can only be executed in a scenario where the L2 FPC no longer serves a purpose.
- Relayer (**new responsibilities**)
  - No change to Relayer deposit sweeping and withdrawal processing (except these operations will cost more gas).
  - Relayer now races to collect FPCFunder bounty. It checks profitability periodically. When profitable, it submits a tx calling `FPCFunder.swapTo...` and claims the bounty.
  - New dir `yarn-project/oxide-relayer/src/fpc_funding/`
    - `submitter.ts`: simulate to estimate gas
      - calls uni v4 helpers to get route, etc
      - calls chainlink oracle to check ETH price (and maybe BOLD price) when determining profitability vs gas
      - calls `profitability` helpers to check bounty and
    - `profitability.ts`:
      - `estimateBounty()`: helper to view bounty for calling `FPCFunder.swapTo...`
        - Returns amount `BOLD` Relayer would be rewarded
        - Probably a view call like `FPCFunder.getBounty()`
      - `evaluateProfit(bountyValue, gasCostValue, minProfit)`: evaluates whether or not it would be profitable enough for the Relayer to call `swapTo...`
        - `bountyValue` and `gasCostValue` passed in here are dollar value based on oracle calls for BOLD and ETH price performed in `submitter`.
    - `fpc_funding_relayer.ts`:
      - Contains `FPCFundingRelayer` (workalike to `DepositRelayer` class).
      - Periodically wakes up and calls `submitter` to check profitability and make call to swap and collect bounty.
- Uniswap v4 on L1 (interface here for reference)
  - Router contract: UniversalRouter
    - More plug-and-play than V4Router.
  - Interface in appendix
- L2 FPC (**new functionality**)
  - **TODO: spec self-claim function - should be able to mimic other contracts that claim fee juice! Need to decide how funding happens here.**
- ZK.Money Frontend (**new functionality**)
  - No new user-facing features.
  - Frontend will auto-trigger a sponsored transaction to the FPC to initiate its claim of a Fee Juice claim from L1.
    - When a user initiates a sponsored operation in the UI, the frontend will check FPC Fee Juice balance. If it is low, the frontend triggers the top-up claim transaction before the user-initiated transaction.
    - **TODO: are we sure the frontend should auto-trigger like this?**
    - **QUESTION: is there a possibility that claims will be so small that L2 gas of the claim transaction consumes the entire value of the claim? As in, the claim tx does not effectively top-up the FPC.**
- Env Registry
  - `deployment_env_manifest.ts` gets new `fpcFunder` address
  - `fund_subsidies.ts` gets a new `managers.FPCFunder`

# Questions/notes

1. If a withdrawal is submitted on L2 pre-freeze, and then rollup is frozen before the withdrawal is finalized on L1, in this design, the withdrawal will still pay a fee to the FPCFunder.
2. Should the FPCFunder follow the latest rollup and therefore point to the corresponding FeeJuice portal? Or should it immutably stick with one rollup?
3. Solidity for swapToFeeJuiceAndDeposit should check bounty (FPCFunder balance) before burning gas to swap! This way if a Relayer is frontrun, it fails fast.
4. One risk of this FPC auto-funding mechanism is that in practice we see way more transfers than expected (more than modeled for: >80 per deposit). This may result in a drained FPC that cannot fund transactions. If this occurs, Labs will not fund the FPC. If anything, we’ll need to drive more user towards deposits to repair system health.

## Appendices

### Appendix: Uniswap v4 Interfaces

- Functions (claude helped here)
  - Perform swap: `IUniversalRouter.execute(commands, inputs, deadline)`
  - Quote a route (off-chain only): `IV4Quoter.quoteExactInput(params) → (amountOut, gasEstimate)`
  - Bridge AZTEC → L2 fee juice: `IFeeJuicePortal.depositToAztecPublic(to, amount, secretHash) → (key, index)`
  - Approve spend: `IERC20.forceApprove(spender, amount)`
  - Build swap payload: `IV4Router.ExactInputParams(...)`
  - Build commands/inputs (TS): `new V4Planner()` → `.addTrade()` → `.addSettle()` → `.addTake()` → `.finalize()`
  - Build the Trade (TS): `Trade.fromRoute(route, amount, tradeType)`
  - Slippage floor (TS): `trade.minimumAmountOut(slippage)`
  - Route → PathKey[] (TS): `encodeRouteToPath(route, exactOutput)`
  - Simulate quoter (TS/viem): `publicClient.simulateContract(...)`
  - Estimate real tx gas (TS/viem): `publicClient.estimateContractGas(...)`
- Types
  - `PoolKey` — identifies a single pool. `{ currency0, currency1, fee, tickSpacing, hooks }`
  - `PathKey` — one hop after the first in a multi-hop route. `{ intermediateCurrency, fee, tickSpacing, hooks, hookData }`
  - `ExactInputParams` — the full multi-hop swap payload. `{ currencyIn, path, minHopPriceX36[], amountIn, amountOutMinimum }`
  - `Actions` — opcode constants packed into `commands`/`inputs`: `SWAP_EXACT_IN, SETTLE_ALL, TAKE_ALL, ...`
