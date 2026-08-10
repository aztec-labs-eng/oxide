# Funding FPC by skimming deposits and withdrawals

We have encountered legal challenges with the original plan to fund an FPC that sponsors Oxide and/or ZK.money transactions. This has led to a new requirement: any FPC explicitly sponsoring private payment app transactions must not be funded by Labs or any subsidiary.

Our team devised a solution that involves extracting fees from deposits and/or withdrawals to sponsor all L2 transfers. This is a design that enables permissionless and decentralized funding of an L2 FPC from Oxide user transactions.

## The Mechanism

1. Users (or Relayers) submit transactions on L1 to deposit or withdraw tokens (BOLD) to/from Oxide.
2. An additional fee is extracted from each user deposit and/or withdrawal.
3. That fee is sent to a dedicated FPC Funder pool on L1. The pool will accumulate fees over time.
4. The FPC Funder pool has a permissionless function "`swapToFeeJuiceAndDeposit`" that will:
   - Swap the entire pool balance from BOLD to AZTEC using Uniswap v4 on L1
   - Deposit that AZTEC to the L2 FPC via the canonical Fee Juice Portal.
   - Reward the caller a percentage of the pool, where the percentage increases over time (up to some maximum of maybe 50% of the pool). This creates a race for someone to execute this swap+deposit operation as soon as it is profitable to do so (taking into account L1 gas cost and price).
5. The L2 FPC will sponsor transactions meeting its criteria as before (such as ZK.money transfers on L2), but when its Fee Juice balance gets low, it will automatically consume messages from L1, claiming the Fee Juice deposits from the FPC Funder contract.

## Flow of fees

Below are the different scenarios for flow of funds (see Appendix A for diagrams):

1. **User self-deposit**: The user pays the Portal directly, which skims the new FPC funding fee before crediting the remainder to the L2 FPC via a message.
2. **Relayer-swept deposit**: The user's funds sit at a SIPA until a Relayer sweeps them into the Pool, which pays the Relayer its standard fee and forwards the rest to the Portal, which then skims the new FPC funding fee before crediting the remainder to the L2 FPC via a message.
3. **User self-withdrawal**: The Portal, already holding the withdrawal's escrowed funds, pays the new FPC funding fee and sends the rest directly to the recipient.
4. **Relayer-processed withdrawal**: A Relayer initiates processing of withdrawals (Relayer→Pool→Portal, with no funds changing hands yet). The Portal then pays out the new FPC fee, the recipient's withdrawal share, and the relayer's tip all directly from its own escrow.
5. **A Relayer triggers a swap+deposit of FPC Funder funds to L2 FPC**: A Relayer triggers the FPC Funder contract to swap its accumulated balance for AZTEC and deposit it as Fee Juice to the L2 FPC. It earns a growing bounty for doing so. L2 FPC lazily claims that Fee Juice whenever its own balance runs low.
6. **A user submits an L2 transaction and FPC sponsors it**: A user submits an L2 transaction with this FPC as their fee payer. FPC checks whether the transaction is doing something the FPC is willing to sponsor (e.g. `Token.transfer`, `Token.withdraw`, Paylink create/claim). If so, FPC pays the transaction fee out of its Fee Juice balance. If that balance is running low, the FPC claims a pending Fee Juice deposit (from the FPC Funder L1 contract) before it pays.

## Profitability and feasibility for sponsorship

See Appendix A for more data and sources of the estimates mentioned here.

Assuming an FPC fee of 1% skimmed from deposits (with $0.25 floor, we have estimated a non-profitability threshold of ~80 sponsored transactions per skimmed deposit. In other words, the FPC should remain funded and able to sponsor L2 transactions as long as there is at least 1 deposit for every 80 L2 transactions. The ZK.money UI can block deposits below the FPC fee floor.

We should be able to get better profitability guarantees by skimming _both_ deposits and withdrawals, although it’s important to note that withdrawals involve a sponsored L2 transaction as well, and it’s unclear whether that was accounted for in the estimations that led to the numbers above.

The idea was floated that UX would be better if we only skimmed FPC fees on withdrawals so that users see their entire balance appear on deposit, but feasibility of this is uncertain (see question below).

## Decisions we need to make

1. ~~Is a flat fee, or percentage preferred? A lower flat fee may be preferred with the caveat that percentage fees have an advantage of bigger deposits subsidizing smaller ones.~~ Smallest possible fixed fee.
2. ~~Will both deposits and withdrawals have fees extracted and sent to the FPC Funder? There was an argument made that UX would be better if fees were only extracted on withdrawals. Is this the case, and would withdrawals on their own be enough to subsidize all L2 transfers? Wouldn't FPC be bricked until the first withdrawal?~~ For now we will extract FPC funding fees on both deposits and withdrawals.
3. ~~Will self-deposit and self-withdrawal flows also have a fee extracted? These are the flows that require no Relayer or other processor.~~ Yes. self-deposit/withdraw flows will have FPC funding fees extracted.
4. ~~Can we (and should we) create an AZTEC/BOLD pool on Uniswap v4 for better slippage? Are there legal implications here of us potentially being the only LP for an AZTEC/BOLD Uniswap v4 pool?~~ For now, we will _not_ create an AZTEC/BOLD pool. **This will create complexity in the Relayer for routing!**
5. What will the exact mechanism be for the increase of FPC Funder reward rate (for caller of `swapToFeeJuiceAndDeposit`)? If the reward is a percentage of the FPC Funder's token balance, will that percentage increase every block, and by how much? Joe empowers us to build a sensible mechanism here.

## Other questions

1. Are we confident enough in the profitability estimations? **Do they take into account the fact that withdrawals involve a sponsored L2 transaction as well?**
2. Does this additional fee transfer on deposits and withdrawals require any gas estimation changes in the Oxide codebase (`CHEAPEST_SIPA_SWEEP_GAS`, `perItemGas`, `batchBaseGas`, etc...).
3. In the original thread, Grego mentioned that the L2 FPC can self-claim because protocol contracts public functions are on the setup allowlist. Just to be crystal clear, the FPC would self-claim the same way any user would claim FJ, requiring only `FeeJuice._increase_public_balance` to be allowlisted?
4. What happens if the FPC runs out of funds despite this entire mechanism? Like if we have 1000 transfers per deposit or withdrawal? How comfortable are we moving forward from the rough math we did in the slack thread?

## Resources

- Original Slack thread about the legal challenges and new requirements
- Slack thread with Alvaro and Grego's proposal of this funding mechanism
- Slack thread explaining things to David

## Appendices

## Appendix A: Flow of funds diagrams

AI helped with these.

### User self-deposit (no relayer)

```mermaid
flowchart LR
    User["User"]
    Portal["OxidePortal"]
    FPCFunder["FPC Funder pool<br/>(accumulates BOLD)"]
    L2Msg(["L1→L2 message:<br/>credit depositor"])

    User -- "1 calls deposit() directly" --> Portal
    Portal -- "2 NEW: FPC funding fee" --> FPCFunder
    Portal -. "3 remainder credited via message" .-> L2Msg

    style FPCFunder fill:#4a2,stroke:#333
```

### Relayer-swept deposit

```mermaid
flowchart LR
    User["User"]
    SIPA["SIPA address<br/>(counterfactual, holds BOLD)"]
    Relayer["Relayer"]
    Pool["Pool"]
    Portal["OxidePortal"]
    FPCFunder["FPC Funder pool<br/>(accumulates BOLD)"]
    L2Msg(["L1→L2 message:<br/>credit depositor"])

    User -- "1 sends BOLD" --> SIPA
    Relayer -. "2 calls sweep()" .-> SIPA
    SIPA -- "3 full balance" --> Pool
    Pool -- "4a existing deposit fee" --> Relayer
    Pool -- "4b remainder" --> Portal
    Portal -- "5 NEW: FPC funding fee" --> FPCFunder
    Portal -. "6 remainder credited via message" .-> L2Msg

    style FPCFunder fill:#4a2,stroke:#333
```

### User self-withdrawal (no relayer)

```mermaid
flowchart LR
    L2Withdraw(["User calls withdraw() on<br/>L2 oxide token contract<br/>(processorTip = 0)"])
    Portal["OxidePortal"]
    Recipient["Recipient"]
    FPCFunder["FPC Funder pool<br/>(accumulates BOLD)"]

    L2Withdraw -. "1 L2→L1 message" .-> Portal
    Recipient -- "2 calls withdraw() directly" --> Portal
    Portal -- "3 NEW: FPC funding fee" --> FPCFunder
    Portal -- "4 amount − proverTip − FPC fee" --> Recipient

    style FPCFunder fill:#4a2,stroke:#333
```

### Relayer-processed withdrawal

```mermaid
flowchart LR
    L2Withdraw(["User calls withdraw() on<br/>L2 oxide token contract<br/>(processorTip > 0)"])
    Portal["OxidePortal<br/>(already escrows the withdrawal's<br/>principal, from the original deposit)"]
    Recipient["Recipient"]
    Relayer["Relayer / Processor"]
    Pool["Pool"]
    FPCFunder["FPC Funder pool<br/>(accumulates BOLD)"]

    L2Withdraw -. "1 L2→L1 message" .-> Portal
    Relayer -. "2 Pool.processWithdrawals(batch)<br/>(function call, no funds move)" .-> Pool
    Pool -. "3 processWithdrawal()<br/>(function call, no funds move)" .-> Portal
    Portal -- "4 NEW: FPC funding fee" --> FPCFunder
    Portal -- "5 amount − processorTip − proverTip − FPC fee" --> Recipient
    Portal -- "6 processorTip" --> Relayer

    style FPCFunder fill:#4a2,stroke:#333
```

### Relayer triggers swap+deposit of FPC Funder funds to L2 FPC

```mermaid
flowchart LR
    FPCFunder["FPC Funder pool<br/>(BOLD balance)"]
    Racer["Racing Relayer<br/>(any permissionless caller)"]
    Uniswap["Uniswap v4<br/>BOLD/AZTEC pool"]
    FeeJuicePortal["Canonical<br/>Fee Juice Portal"]
    L2FPC["L2 FPC<br/>(Fee Juice balance)"]
    L2Txs(["Sponsored L2 transfers"])

    Racer -- "calls swapToFeeJuiceAndDeposit()" --> FPCFunder
    FPCFunder -- "swaps entire balance" --> Uniswap
    Uniswap -- "returns AZTEC" --> FPCFunder
    FPCFunder -- "reward: growing % of pool<br/>(up to ~50% max)" --> Racer
    FPCFunder -- "deposits AZTEC as Fee Juice" --> FeeJuicePortal
    FeeJuicePortal -. "L1→L2 message" .-> L2FPC
    L2FPC -- "claims message lazily,<br/>only when own balance low" --> L2FPC
    L2FPC -- "pays gas for" --> L2Txs

    style FPCFunder fill:#4a2,stroke:#333
    style L2FPC fill:#24a,stroke:#333
```

### FPC sponsors user’s L2 transaction

```mermaid
flowchart LR
    User["User"]
    FPC["L2 FPC<br/>(Fee Juice balance)"]
    AppLogic(["User's app-logic call<br/>(transfer / withdraw / paylink / etc. —<br/>must be on FPC's whitelist)"])
    Sequencer["Sequencer"]
    FeeJuicePortal["Canonical<br/>Fee Juice Portal"]

    User -- "1 setup: names FPC as fee payer" --> FPC
    User -- "2 app logic: whitelisted call executes" --> AppLogic
    FPC -- "3 teardown: pays tx fee<br/>from Fee Juice balance" --> Sequencer
    FPC -. "4 if balance low: self-claims<br/>pending Fee Juice deposit" .-> FeeJuicePortal

    style FPC fill:#24a,stroke:#333
```

### Appendix B: Aztec Connect usage data

(from Slack thread)

Source: Joe pulled this from `processRollup` calldata as a real-world reference point for the FPC-funding sustainability model.

#### Raw totals (13,291 rollup blocks decoded)

| Tx type                 | Count   |
| ----------------------- | ------- |
| deposit                 | 366,307 |
| send (transfer)         | 521,880 |
| withdraw                | 252,162 |
| account _(skipped)_     | 265,893 |
| defiDeposit _(skipped)_ | 269,523 |
| defiClaim _(skipped)_   | 269,523 |
| padding _(skipped)_     | 251,864 |

#### Per-active-day rates

Period: 2022-06-08 → 2026-06-15 (1,469 calendar days, 655 days with rollup activity)

| Tx type          | Per active day |
| ---------------- | -------------- |
| deposits         | 559.25         |
| transfers (send) | 796.76         |
| withdrawals      | 384.98         |

**Caveats flagged by Joe:**

- Possibly skewed by airdrop farmers who made a minimum deposit just to create an account.
- Possibly skewed by people depositing specifically to do DeFi — a use case Oxide doesn't have yet but expects to add.
