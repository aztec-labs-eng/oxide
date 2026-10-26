# FPC Funding

L2 operations in Oxide are sponsored: a Fee Paying Contract (FPC) pays the fee juice, so a user who holds only portal tokens can transact. The FPC therefore needs a continuous supply of fee juice, and no operator must have to top it up by hand.

Fees collect in an `FPCFunder` contract, which anyone can call to swap the collected balance into the rollup's fee asset and bridge it to the FPC. The caller gets a bounty for the call. On L2, anyone can claim the bridged amount for the FPC.

## Sources of funds

The portal does not fund the FPC. It takes no fee from deposits or withdrawals, and it does not know the `FPCFunder`. This keeps one portal design for all tokens, and lets the fee policy change without a new portal.

A funder accepts its input token from any sender. The registration controller pays the registration fee to an allowlisted beneficiary, which is the funder of the fee token's bridge (see [l1_user_account_management.md](./l1_user_account_management.md)). Other periphery contracts can pay a funder in the same way.

The `ForwardingTable` names the beneficiary of the deposit fees (see [l1_user_account_management.md](./l1_user_account_management.md)). Today the beneficiary is the funder of the fee token's bridge. One beneficiary receives the fees of all rows, and each fee is in the token of its row. On each sweep, the SIPA pays the `beneficiaryFee` of the row to the beneficiary.

### Withdrawal fee

The plain withdrawal executor and the multi-step executor inherit `FeeChargingExecutorBase`, which pays a fixed fee to the funder of its bridge from each withdrawal before the executor runs. The fee is in the bridge's token. The multi-step executor also pays the fee when the recovery account takes the asset of a withdrawal whose calls cannot run. Refunds pay no fee, and a withdrawal that names an executor of its own (see [withdraw_and_execute.md](./withdraw_and_execute.md)) pays no fee.

The executor reverts a withdrawal if its amount after the prover tip is not more than the fee. Such a withdrawal gives nothing to its recipient, and the FPC pays its L2 fee, so without this check anyone could create it for free and make the withdrawal subsidy pay to relay it. The withdrawal can never land, so its amount after the prover tip stays in the Portal. The prover can still claim its tip. The client rejects such a withdrawal before it sends it.

## The funder contract

The `FPCFunder` contract holds the collected fees and converts them. It has no owner and no configuration after deployment. The rollup binding, the swap route, and the L2 beneficiary are all fixed at construction.

The funder is pinned to one rollup version. It resolves the fee asset and the fee juice portal from the registry once, at construction, and keeps them. It does not follow the latest rollup: a new rollup version gets its own portal deployment, and a new funder needs to come with it.

The swap route is fixed in code.
The hardcoded route is necessary for the contract to be safe against griefing and being permissionless at the same time.

Each call uses at most a fixed amount of the input token. The rest stays in the funder for later calls. Only one successful call is allowed per L1 block, so repeated calls cannot convert a large accumulated balance in the same block. An attacker cannot use one flash-funded manipulation to convert the whole accumulated balance: they must repeat the attack in later blocks or keep the pool manipulated between blocks. The amount limit is intended to make each separate attack uneconomic.

### One funder for each bridge

Each bridge has its own funder, and the bridge's fees go to that funder.

A funder can swap only one token: its input token. If a funder gets a different token, that token stays there permanently. So each fee must be paid in the input token of the funder that gets it.

The forwarding table sends the fees of all its rows to one beneficiary, and each fee is in the token of its row. So a row can have a nonzero `beneficiaryFee` only if the beneficiary can swap that row's token.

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

The beneficiary is a counterfactual address. The deploy derives it from three values in the bridge seed (the ClaimFPC contract class id, the password hash, and a salt) and records the address and the salt in the version manifest, so the FPC is deployed at that address after the funder exists. The FPC binds the `NameRegistry` and its domain owner once, at configuration. When the deploy finds that the address was already used with a registry or domain owner that has since changed, it refuses to continue, because that FPC can not be configured again. The operator writes a new salt in the bridge seed, and the deploy derives a new address. The funder binds its beneficiary, so a new address gets a new funder and a new withdrawal executor in a new revision of the bridge. The Portal stays.
