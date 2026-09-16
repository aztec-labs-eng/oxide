# FPC Funding

L2 operations in Oxide are sponsored: a Fee Paying Contract (FPC) pays the fee juice, so a user who holds only portal tokens can transact. The FPC therefore needs a continuous supply of fee juice, and no operator must have to top it up by hand.

The portal funds it from the value that already moves through it. Each deposit and each withdrawal pays a small flat cut on L1. The cut collects in the `FPCFunder` contract, which anyone can call to swap the collected balance into the rollup's fee asset and bridge it to the FPC. The caller gets a bounty for the call. On L2, anyone can claim the bridged amount for the FPC.

[Requirements discussed here.](https://app.notion.com/p/Funding-FPC-by-skimming-deposits-and-withdrawals-3b5a1f6b0e35807badaee5bb5fb6c9a9?pvs=21)

## The cut

The cut is a flat amount in the underlying token. It is fixed when the portal is deployed and cannot change afterwards.

On a deposit, the portal takes the cut out of the deposited amount and credits the remainder on L2 to the recipient. The net amount is the deposit for all purposes after that: the L2 message, the deposit event, and the portal's rate limits all use it. A deposit that is not larger than the cut is rejected.

On a withdrawal, the portal takes the cut from the amount that is left after the processor tip and the prover tip. Two rules apply:

- The cut is capped at that net amount. The L2→L1 message is already fixed when it arrives on L1, so a revert would strand the withdrawal forever. A withdrawal smaller than the cut therefore cuts for fee juice what it holds, and the recipient gets nothing.
- The cut is waived while the portal is frozen. A frozen portal has no live L2 to sponsor.

The refund flows never pay the cut, because they are only reachable when the portal is frozen.

## The funder contract

The `FPCFunder` contract holds the collected cut and converts it. It has no owner and no configuration after deployment. The rollup binding, the swap route, and the L2 beneficiary are all fixed at construction.

The funder is pinned to one rollup version. It resolves the fee asset and the fee juice portal from the registry once, at construction, and keeps them. It does not follow the latest rollup: a new rollup version gets its own portal deployment, and a new funder needs to come with it.

The swap route is fixed in code.
The hardcoded route is necessary for the contract to be safe against griefing and being permissionless at the same time.

Each call uses at most a fixed amount of the input token. The rest stays in the funder for later calls. Only one successful call is allowed per L1 block, so repeated calls cannot convert a large accumulated balance in the same block. An attacker cannot use one flash-funded manipulation to convert the whole accumulated balance: they must repeat the attack in later blocks or keep the pool manipulated between blocks. The amount limit is intended to make each separate attack uneconomic.

## The caller bounty

Any account can call the funder to swap and bridge the collected funds. The contract pays the caller a bounty in the input token, and bridges the remainder of the amount available for that call.

The bounty is a share of the amount used for the call, up to the funding limit. It ramps linearly from a minimum percentage to a maximum percentage over a fixed number of hours after the last successful swap. The ramp discovers the price: a call that is not yet worth its gas becomes worth it if the caller waits. The floor removes the dead zone right after a call, so a sudden inflow of deposits can be converted quickly. The cap bounds what the first caller back can take after some time without swaps.

The contract also refuses to run below a minimum balance, and reports a zero bounty in that state. This stops callers from paying L1 gas to bridge dust. It also reports a zero bounty after a successful call in the same L1 block, because the next call must wait for a later block.

## Racing for the bounty

Relayers run an FPC funding mode. It reads the current balance and bounty, converts the gas cost of the call into input-token units, and calls the funder only when the bounty covers that break-even point.

The call goes through the `OperationExecutor` (see [Relayer](./relayer.md)) with the break-even point as the minimum payout. The profitability test is therefore enforced on L1, if another caller wins the race first, or the bounty is smaller than expected, the transaction reverts. Sent through a private mempool, a lost race costs nothing to the relayer.

A relayer that finds the call unprofitable does nothing and tries again later.

## Claiming on L2

The funder bridges the fee asset through the fee juice portal to its fixed L2 beneficiary, and uses the public constant secret for the claim. The claim is therefore permissionless: anyone can complete it, and it can only credit the beneficiary.

This needs no new L2 contract. The beneficiary can be any FPC, and the claim is the standard fee juice claim protocol mechanism.

The beneficiary is a counterfactual address. The deploy derives it from three deployment-env inputs (the ClaimFPC contract class id, the password hash, and a salt) and records the address and the salt in the version manifest, so the FPC is deployed at that address after the funder exists. The FPC binds the `NameRegistry`, its domain owner and the `OxideAccountFactory` once, at configuration. When the deploy finds that the address was already used with a registry, domain owner or account factory that has since changed, it refuses to continue, because that FPC can not be configured again. The operator seeds a new salt, and the deploy derives a new address. The manifest step applies the same rule before it publishes: a version whose FPC was derived against another factory is not published, and neither is a version whose record does not say which factory its FPC binds. `deploy:backfill-fpc-factory` supplies that evidence for a record taken before the deploy wrote the field. It resolves a record only when a reading of the FPC's own configuration and the published entry of that beneficiary name one factory.
