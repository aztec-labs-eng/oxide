# FPC Funding

A Fee Paying Contract (FPC) pays the fee juice of L2 operations, so a user who holds only portal tokens can transact. Protocol fees keep the FPC funded, so no operator has to top it up by hand.

```mermaid
flowchart LR
  S[SIPAs] -- deposit fee --> C[Fee converter]
  W[Withdrawal executors] -- withdrawal fee --> C
  C -- AZTEC --> P[FeePool]
  P -- AZTEC, up to the rate cap --> F[FPCFunderFeePool]
  F -- fee juice deposit --> J[Fee juice portal]
  J -. claim on L2, by anyone .-> FPC
```

## Fees

The Oxide core does not enforce fees. Fees belong to the app level, so a user who calls the contracts directly can avoid them. Each fee is in the token of its flow.

- Deposits: a SIPA reads the fee from the `ForwardingTable` (see [l1_user_account_management.md](./l1_user_account_management.md)). The fee can be 0.
- Withdrawals: some executors charge a fixed fee, and others expect the user to set the fee (see [withdraw_and_execute.md](./withdraw_and_execute.md)).

## Fee converter

The fee converter converts the fees in all tokens to AZTEC, the fee asset of the rollup. It has no owner and no fixed swap route, and anyone can complete a conversion. It does not sell when it does not have a recent price that it can trust.

## FeePool and funder

The `FeePool` pays each of its spenders up to the spender's rate cap. The `FPCFunderFeePool` is a spender. Each call bridges all that it can pull, if that is at least a minimum amount. The funder pays no bounty, because relayers are expected to call it as part of their normal work.

The funder is pinned to one rollup version. When that rollup is no longer canonical, the funder stops, and anyone can remove it from the pool.

## Claiming on L2

The deposit uses the public constant secret, so anyone can claim it on L2, and the claim can only credit the FPC. The FPC address is counterfactual, and the deploy derives it from the bridge seed. The funder binds the address, so a new FPC address needs a new funder.
