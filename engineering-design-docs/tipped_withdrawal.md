# Oxide Tipped Withdrawal Design

## 1. Summary

This document defines the Oxide withdrawal system with built-in tipping to incentivise:

- **Processors** to finish claiming the L2 → L1 message on L1
- **Provers** to submit proofs early

The system is designed such that:

- Users do not need to submit L1 transactions
- Incentives are embedded in the withdrawal itself
- Processing and proving are fully permissionless

---

## 2. Design Principles

- **Single canonical withdrawal format** (no legacy paths)
- **Permissionless execution** via Pool
- **Deterministic reward attribution**
- **Clear separation of concerns**:

```
Pool = accounting + batching + claim verification
Portal = custody + message/signature/proof verification + token release
Governance/SubsidyManager = reward policy
```

Terminology:

- **Tip**: user-funded amount deducted from the withdrawal/refund amount.
- **Subsidy**: funded amount paid by the SubsidyManager.
- **Reward**: total amount earned by a processor or prover, i.e. `tip + subsidy`.

---

## 3. Data Model

### Canonical withdrawal format

```solidity
struct WithdrawContent {
  address recipient;
  uint256 amount;
  uint256 processorTip;
  uint256 proverTip;
  uint256 randomness;
}
```

- `amount` is the total withdrawn amount.
- `processorTip` and `proverTip` are deducted from `amount`.
- `randomness` prevents collisions between withdrawals with otherwise identical content.

### Message Commitment

L2 emits:

```solidity
contentHash = sha256ToField(
  abi.encodeWithSignature(
    "tippedWithdraw(address,uint256,uint256,uint256,uint256)",
    recipient,
    amount,
    processorTip,
    proverTip,
    randomness
  )
);
```

- These values are chosen by the L2 sender and cannot be modified during processing or claiming.
- The TEE signs the resulting `messageHash`, derived from the same `contentHash`.
- The Portal recomputes the same `contentHash` when verifying the withdrawal.

### Discoverability

Upon withdraw a user emits a private **unencrypted** log containing:

```text
prefix
l1_recipient
amount
processorTip
proverTip
randomness
tee_signature
```

The prefix has a fixed value:

```text
WITHDRAWAL_PUBLISHING_TAG = sha256_to_field("withdrawalPublishing".as_bytes())
```

This enables:

- processors to evaluate profitability
- provers to evaluate proof rewards
- withdrawals to be executed by anyone with the published information

---

## 4. L2 Flow

1. User selects:
   - recipient
   - amount
   - processorTip
   - proverTip

2. TEE validates the withdrawal.

3. L2 token contract:
   - consumes notes
   - emits the L2 → L1 message
   - emits the withdrawal private log

---

## 5. Prover Flow

For each epoch, a prover estimates the maximum claimable prover reward that would become available if they submitted a proof for a given sub-epoch length. If the expected reward exceeds the proof submission and reward claim costs, the prover submits a (partial) epoch proof containing consecutive checkpoints up to the latest checkpoint they want to prove.

After the proof is accepted, the prover can claim rewards for withdrawals that became consumable because of that proof.

See [Prover Economics](#18-prover-economics) for how profitability is estimated.

### Claim API

```solidity
pool.claimProverRewards(
  WithdrawContent content,
  uint256 epochNumber,
  uint256 leafIndex,
  bytes32[] calldata path,
  uint256 checkpointNumber
)
```

### Eligibility Rule

The prover tip rewards the proof that first made the withdrawal consumable.

For a withdrawal at position `P`, the eligible reward bucket is the smallest accepted proof length `L` such that:

```text
L >= P
```

Example:

```text
Withdrawal position P = 10

Accepted proof lengths:
L = 8   -> does not include position 10
L = 12  -> first proof that includes position 10
L = 20  -> also includes position 10
```

The eligible bucket is therefore:

```text
L = 12
```

Later proofs that also contain the withdrawal do not receive the withdrawal’s prover tip, because they did not make the withdrawal consumable earlier.

### Eligibility Verification

1. Derive the checkpoint position `P` from the message's `messageLeafIndex` within the epoch tree:

```solidity
checkpointIndex = messageLeafIndex >> (path.length - OUT_HASH_TREE_HEIGHT);
P = checkpointIndex + 1;
```

2. Prove that the withdrawal message `M` is included in the Outbox by providing a Merkle proof against `Outbox.epochs[epoch].roots[L - 1]`

3. Establish `L` is the smallest submitted length covering it:

- check `subEpoch[L].summedShares > 0`,
- and `Outbox.epochs[epoch].roots[L' - 1] == 0` for every `L'` in `[P, L-1]`

> **Why is `Outbox.roots[L' - 1] == 0` ignored?**
> `subEpoch[length]` is updated for every accepted proof submission of that length. However, `Outbox.roots[length - 1]` is only written when the proof extends the currently proven tip of the epoch. As a result, a proof may contribute shares to subEpoch[length] without making the withdrawals consumable earlier than a longer proof.

4. Verify that the prover is in the set:

```solidity
getHasSubmitted(epoch, L, prover)
```

### Reward Attribution

1. Retrieve the reward bucket:

```solidity
subEpoch = RewardLib.subEpoch[L]
```

2. Compute the total prover reward:

```text
totalProverReward = proverTip + extraProverSubsidy
```

3. Split the reward proportionally:

```text
claim = totalProverReward * subEpoch.shares[prover] / subEpoch.summedShares
```

### Claim Tracking

Pool tracks the claims per `(epoch, messageLeafIndex, prover)`:

```solidity
mapping(uint256 epoch => mapping(uint256 messageLeafIndex => mapping(address prover => bool))) claimed;
```

This prevents the same prover from claiming the same withdrawal reward more than once, while still allowing multiple provers with shares in the eligible reward bucket to claim their proportional rewards.

---

## 6. Processor Flow

Processors monitor withdrawal logs and wait until the relevant message becomes consumable from the Outbox.

For each candidate withdrawal, the processor:

1. retrieves the withdrawal log
2. reconstructs the withdrawal content and verified an L2->L1 message was emitted in the same tx
3. fetches membership hints from the node to prove message inclusion
4. estimates processor reward and gas cost
5. submits a batch to the Pool once processing is profitable

See [Processor Economics](#17-processor-economics) for how profitability is estimated.

### Pool APIs

All withdrawals in a batch target the same Portal/token.

```solidity
struct WithdrawalArgs {
  WithdrawContent content;
  uint256 epochNumber;
  uint256 leafIndex;
  bytes32[] path;
  uint256 checkpointNumber;
  bytes32 withdrawalId;
  bytes teeSignature;
}

function processWithdrawals(
  address portal,
  WithdrawalArgs[] calldata withdrawals,
  uint256 minProcessorReward
) external;

function processWithdrawalsAllowingSkip(
  address portal,
  WithdrawalArgs[] calldata withdrawals,
  uint256 minProcessorReward
) external returns (ProcessResult[] memory results);
```

`minProcessorReward` is a per-withdrawal minimum. For each successfully processed withdrawal:

```text
processorReward >= minProcessorReward
```

The Pool also enforces the protocol minimum:

```text
processorReward >= minProcessorTip[token]
```

If a processor wants to process withdrawals for multiple tokens, it calls the Pool once per Portal/token.

### Processing Steps

For each withdrawal:

1. Query subsidy from the SubsidyManager:

```solidity
extraProcessorSubsidy =
  subsidyManager.withdrawalSubsidy(
    portal,
    content,
    totalProcessorSubsidy
  );
```

The Pool maintains totalProcessorSubsidy (step 5) while processing the batch and passes the current accumulated subsidy amount to the SubsidyManager.

The SubsidyManager uses this value to determine whether enough budget remains for the current withdrawal. If the remaining budget is not enough to pay the full configured subsidy, it returns zero rather than a partial subsidy.

2. Compute processor reward:

```text
processorReward = content.processorTip + extraProcessorSubsidy
```

3. Enforce per-withdrawal minimums:

```solidity
require(processorReward >= minProcessorReward);
require(processorReward >= minProcessorTip[token]);
```

For `processWithdrawals`, failure reverts the whole batch.

For `processWithdrawalsAllowingSkip`, failure skips the current withdrawal and continues processing the rest of the batch.

4. Call Portal:

```solidity
portal.withdraw(...WithdrawalArgs);
```

If called from `processWithdrawalsAllowingSkip`, the Pool catches Portal reverts and skips the failed withdrawal.

5. Accumulate processor tips and subsidies separately:

```solidity
totalProcessorTip += content.processorTip;
totalProcessorSubsidy += extraProcessorSubsidy;
```

### Settlement

After the batch:

Portal releases user-funded processor tips:

```solidity
portal.release(totalProcessorTip, msg.sender);
```

SubsidyManager releases processor subsidies:

```solidity
subsidyManager.release(token, totalProcessorSubsidy, msg.sender);
```

Semantically, the processor reward is calculated per successfully processed withdrawal, but settlement is batched per token for gas efficiency.

---

## 7. Portal Responsibilities

Withdrawal verification remains the same:

- verify message
- verify TEE signature
- mark withdrawal as spent
- consume Outbox message

The Portal transfers the recipient amount with tips deducted:

```text
recipientAmount = amount - processorTip - proverTip
```

The Portal releases user-funded tips:

```solidity
function release(uint256 amount, address to) external {
  require(msg.sender == pool);
  UNDERLYING.safeTransfer(to, amount);
}
```

The Portal does not determine subsidy amounts. Subsidy policy and subsidy funds are managed by the SubsidyManager.

### Direct Call Rule

Direct calls to the Portal are allowed only for zero-tip withdrawals:

```solidity
if (msg.sender != pool) {
  require(processorTip == 0 && proverTip == 0);
}
```

| Case             | Allowed |
| ---------------- | ------- |
| direct + no tips | ✅      |
| direct + tips    | ❌      |
| pool + any tips  | ✅      |

This allows subsidy-only processing through the Pool while preventing direct callers from bypassing the tipped reward flow.

---

## 8. Subsidy Model

### Funding

Subsidies are funded by a governance-controlled SubsidyManager.

Subsidy funds are held in the SubsidyManager, not in the Portal. This keeps Portal accounting focused on custody and user-funded tips.

### Responsibilities

```text
Governance/SubsidyManager = reward policy
```

Governance configures:

- `minProcessorTip[token]`
- subsidy policy per token / Portal / operation type
- subsidy budgets and caps

### Default Subsidy Policy

The recommended initial subsidy policy is a top-up to the minimum processor reward:

```text
targetReward = minProcessorTip[token]
```

```solidity
extraProcessorSubsidy =
  min(
    max(0, targetReward - processorTip),
    maxProcessorSubsidy[token][operationType]
  )
```

This means the SubsidyManager only pays what is needed to bring the processor reward up to the target, subject to a configured cap.

This also handles the case where governance increases `minProcessorTip[token]` after a withdrawal was created. Older withdrawals can still be processed if the SubsidyManager funds the difference.

For prover rewards, the same model can be used:

```solidity
extraProverSubsidy =
  min(
    configuredProverSubsidy[token][operationType],
    availableBudget
  )
```

### Subsidy Allocation

Subsidy allocation is coordinated by the Pool during batch processing.

The Pool maintains the running total subsidy already allocated in the current batch:

```solidity
uint256 totalProcessorSubsidy;
```

The SubsidyManager uses `totalProcessorSubsidy` to determine how much budget remains for the current batch. If the remaining budget is not enough to pay the full configured subsidy for the current withdrawal, it returns zero rather than a partial subsidy.

### Guarantees

- User-funded tips are committed in the withdrawal content.
- Subsidies are optional and depend on available SubsidyManager budget.
- Processors can enforce their minimum acceptable reward through `minProcessorReward`.

### minProcessorTip Handling

The Pool checks the total processor reward against `minProcessorTip[token]`:

```solidity
require(
  content.processorTip + extraProcessorSubsidy >= minProcessorTip[token]
);
```

This allows governance to raise `minProcessorTip[token]` without permanently stranding already-created withdrawals, as long as the SubsidyManager funds the difference.

---

## 9. Refund Flows

All refund flows are supported by Atlatl:

- `refundFrozenNotes`
- `refundFrozenDeposit`
- `refundUnprocessedDeposit`

The public inputs of the circuits, which match the digest the TEE signs over, include an additional value:

```text
processorTip
```

Refund flows do not have `proverTip`, because no partial proof submission is needed to make the refund consumable.

### Pool Tipped Refund APIs

A processor can process multiple refund bundles through the Pool:

```solidity
processTippedRefunds(...)
processTippedRefundsAllowingSkip(...)
```

For each refund:

- recipient receives `amount - processorTip`
- processor receives: `processorTip + extraProcessorSubsidy`

As with withdrawals, tips are paid by the Portal and subsidies are paid by the SubsidyManager.

### Refund Bundles

For refund flows that require private witnesses, the user generates the proof and obtains the TEE signature locally.

The published bundle includes:

- refund type
- recipient
- amount
- processorTip
- refund-specific public inputs
- Noir proof
- TEE signature

Anyone with access to the bundle can execute it.

The user does not publish private witnesses, such as note secrets or message secrets.

### Future Extension: Refund Bundle Marketplace

A future component can provide a marketplace or relay layer where users publish prepared refund bundles and processors discover profitable bundles to execute.

---

## 10. Processor Economics

For a processor to profit from processing withdrawals, the expected processor reward should exceed the batch processing cost.

For each successfully processed withdrawal:

```text
processorReward = processorTip + extraProcessorSubsidy
```

For a batch:

```text
expectedReward =
  sum(processorTip + extraProcessorSubsidy)
```

The batch is profitable when:

```text
expectedReward > processWithdrawalsCost
```

where:

```text
processWithdrawalsCost = gas_processWithdrawals * tokenPricePerGas
```

Gas estimates:

```text
Pool.processWithdrawals = TBD
```

The processor can enforce a per-withdrawal minimum through:

```text
minProcessorReward
```

---

## 11. Prover Economics

For a prover to profit from submitting an early partial proof, the expected reward should exceed the proof submission and claim costs.

The maximum claimable reward for a proof length is:

```text
maximumClaimableReward =
  sum(proverTip + extraProverSubsidy)
```

over withdrawals that would become consumable because of that proof.

However, the exact claim amount cannot be known at submission time because the final share distribution depends on all accepted contributors to the eligible reward bucket.

A prover should estimate:

```text
expectedReward =
  expectedShareFraction * maximumClaimableReward
```

where:

```text
0 < expectedShareFraction <= 1
```

The proof is profitable when:

```text
expectedReward >
  proofSubmissionCost + claimCost
```

where:

```text
proofSubmissionCost = gas_submitEpochRootProof * tokenPricePerGas
claimCost = gas_claimProverRewards * tokenPricePerGas
```

Gas estimates:

```text
Rollup.submitEpochRootProof ≈ 1.8M gas
Pool.claimProverRewards = TBD
```

---

## 12. Setup

Deployment order:

1. Deploy the SubsidyManager.
2. Deploy the Pool, setting the SubsidyManager address as an immutable constructor argument.
3. Deploy the Portal, setting the Pool address as an immutable constructor argument.
4. Register the Portal in the Pool
5. Fund the SubsidyManager.

During Portal registration, the Pool enforces the one-Portal-per-token invariant.

The Pool reads the Portal's underlying token:

```solidity
IERC20 token = portal.token();
```

Then it verifies:

```solidity
require(address(token) != address(0), InvalidToken());
require(address(portalFor[token]) == address(0), PortalAlreadyRegisteredForToken());
require(portal.tipPool() == address(this), WrongTipPool());
```

If these checks pass, the Pool caches:

```solidity
portalFor[token] = portal;
tokenOf[portal] = token;
isRegistered[portal] = true;
```

This gives the system the invariant:

- token -> at most one registered Portal
- Portal -> exactly one underlying token

The `portal.tipPool() == address(this)` check is only required at registration. During processing, the Portal itself enforces that only its configured Pool can call privileged functions.

Governance initiates Portal registration and configures subsidy policy:

- `minProcessorTip[token][operationType]`
- `maxProcessorSubsidy[token][operationType]`
- `minProverTip[token][operationType]`
- `maxProverSubsidy[token][operationType]`

---

## 13. Tasks

- Update withdrawal content and message encoding.
- Update Portal withdrawal handling.
- Implement SubsidyManager.
- Implement Pool registration.
- Implement Pool batch withdrawal processing.
- Implement prover reward claims.
- Add batch tipped refunds support.
- Add processor script.
- Add prover claim script.
