# Atlatl - Tipped Withdrawal

## Summary

This document defines Atlatl, a generic withdrawal system with built-in tipping to incentivize:

- **Processors** to finish claiming the L2->L1 message on L1
- **Provers** to submit proofs early

The system is designed such that:

- Users do not need to submit L1 transactions
- Incentives are embedded in the withdrawal itself
- Processing and proving are fully permissionless

---

## Components

The system is split into three components with distinct responsibilities:

### 1. Pool = accounting + batching + claim verification

The Pool coordinates processor and prover rewards. It never verifies withdrawal messages itself and never holds custody of user funds.

### 2. Portal = custody + message/signature/proof verification + token release

The Portal remains the source of truth for withdrawal validity and token custody.

The Portal does not determine reward policy and does not track prover claims.

### 3. SubsidyManager = reward policy + subsidy reserve

Subsidy providers can control reward policy through SubsidyManager contracts.

A SubsidyManager does not verify withdrawals and never holds Portal user escrow. It only holds funds reserved for subsidy payouts.

---

## Terminology

- **Processor**: permissionless actor that submits withdrawal/refund finalization transactions through the Pool.
- **Prover**: actor that submits epoch or partial epoch proofs, making withdrawals consumable and potentially earning prover rewards.
- **Tip**: user-funded amount deducted from the withdrawal/refund amount.
- **Subsidy**: funded amount paid by a SubsidyManager.
- **Reward**: total amount earned, i.e. `tip + subsidy`.
  - **Processor reward**: `processorTip + processorSubsidy`.
  - **Prover reward**: `proverTip + proverSubsidy`.
- **Processor minimum reward**: processor-supplied per-withdrawal floor passed to Pool processing APIs.
- **Portal escrow**: user withdrawal funds held by the Portal, including user-funded tips until released.
- **Subsidy reserve**: funds held by a SubsidyManager for subsidy payouts.

---

## Data Model

Atlatl does not enforce a canonical withdrawal content format. Each Portal defines the payload it accepts and the commitment it validates. However, the commitment must be emitted in the form of an L2->L1 message.

In general, a user specifies withdrawal content on L2 and sends a transaction that emits an L2-> L1 message with the hash of the withdrawal content. The content must include information for reward accounting to compute the processor and prover tips.

Processors and provers also need enough data to evaluate and execute the operation. A Portal can make this data discoverable through an unencrypted private log, a public log, or an offchain publication path.

### Example Withdrawal Content

An Oxide-style Portal can use content like:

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

The content is committed as:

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

The L2 token contract emits an **unencrypted** private log containing:

```text
prefix
l1_recipient
amount
processorTip
proverTip
randomness
tee_signature
```

The prefix have a fixed value:

```text
WITHDRAWAL_PUBLISHING_TAG = sha256_to_field("withdrawalPublishing".as_bytes())
```

This enables:

- processors to evaluate profitability
- provers to evaluate proof rewards
- withdrawals to be executed by anyone with the published information

---

## Prover Flow

For each epoch, a prover estimates the maximum claimable prover reward that would become available by submitting a proof for a given sub-epoch length. If the expected reward exceeds the proof submission and reward claim costs, the prover submits a (partial) epoch proof containing consecutive checkpoints up to the latest checkpoint they want to prove.

After the epoch is proven, the prover can claim rewards for withdrawals that became consumable because of that proof.

See [Prover Economics](#prover-economics) for how profitability is estimated.

### Pool APIs

```solidity
struct RewardContext {
  bytes4 operationSelector;
  uint256 epochNumber;
  uint256 checkpointNumber;
  uint256 messageLeafIndex;
  uint256 tip;
}

struct ProverClaim {
  bytes claimData;
  RewardContext subsidyContext;
  uint256 proofLength;
  bytes32[] path;
}

function claimProverRewards(
  address portal,
  address subsidyManager,
  address prover,
  ProverClaim[] calldata claims,
  uint256 minProverReward
) external;

function claimProverRewardsAllowingSkip(
  address portal,
  address subsidyManager,
  address prover,
  ProverClaim[] calldata claims,
  uint256 minProverReward
) external;
```

All claims in a batch target the same Portal/token and use the same caller-selected SubsidyManager. If a prover wants to claim rewards for multiple tokens or through multiple SubsidyManagers, it calls the Pool once per Portal/token/SubsidyManager combination.

The reward is always paid to `prover`. Any address may submit the transaction on behalf of the prover.

`claimData` is interpreted only by the Portal. The caller-supplied `subsidyContext`, `proofLength`, and path are used by the Pool for early subsidy checks and prover-eligibility checks.

`minProverReward` is the prover's per-claim minimum acceptable reward.

### Prover Reward Precheck

Before calling the Portal, the Pool uses Pool-visible proof state to derive `L` and `proverShareFraction`, then uses the caller-supplied `subsidyContext` to query the selected SubsidyManager and enforce the prover's minimum acceptable reward.

The Pool maintains the running `totalSubsidy` while processing the batch and passes the current accumulated subsidy amount to the selected SubsidyManager.

```solidity
subEpoch = RewardLib.subEpoch[claim.proofLength];

extraProverSubsidy = subsidyManager.proverSubsidy(claim.subsidyContext, totalSubsidy);

proverShareFraction = subEpoch.shares[prover] / subEpoch.summedShares;

expectedClaim = (claim.subsidyContext.tip + extraProverSubsidy) * proverShareFraction;

require(expectedClaim >= minProverReward);
```

For `claimProverRewards`, failure reverts the whole batch.

For `claimProverRewardsAllowingSkip`, failure skips the current claim and continues processing the rest of the batch without calling the Portal.

The caller-supplied context is only an early profitability and subsidy-policy input. Before tracking the claim or releasing rewards, the Pool calls the Portal, reconstructs the authoritative context, and checks that it matches `claim.subsidyContext`.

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

Later proofs that also contain the withdrawal do not receive the withdrawal's prover tip, because they did not make the withdrawal consumable earlier.

The claimant supplies `proofLength` explicitly because the eligible proof length can be greater than the checkpoint position `P` that emitted the message. The Pool validates that this supplied length is the first submitted length covering `P`.

### Eligibility Verification

1. Confirm the epoch is closed:

```solidity
epoch = claim.subsidyContext.epochNumber;
Rollup.getCurrentEpoch() > epoch
```

This ensures the set of provers that submitted the eligible proof length is final, so the Pool can compute each prover's proportional share using a stable `subEpoch[L]`.

2. Derive the checkpoint position `P` from `claim.subsidyContext.messageLeafIndex` within the epoch tree:

```solidity
checkpointIndex = claim.subsidyContext.messageLeafIndex >> (claim.path.length - OUT_HASH_TREE_HEIGHT);
P = checkpointIndex + 1;
```

3. Validate that the supplied `proofLength` is the smallest submitted length covering `P`:

- check `claim.proofLength <= MAX_CHECKPOINTS_PER_EPOCH`
- check `claim.proofLength >= P`
- check `subEpoch[claim.proofLength].summedShares > 0`
- check `Outbox.epochs[epoch].roots[L' - 1] == 0` for every `L'` in `[P, claim.proofLength - 1]`

> **Why check `Outbox.epochs[epoch].roots[L' - 1] == 0`?**
> `subEpoch[length]` is updated for every accepted proof submission of that length. However, `Outbox.epochs[epoch].roots[length - 1]` is only written when the proof extends the currently proven tip of the epoch. So if a shorter proof is submitted after a longer proof, subEpoch[length] will record the prover id, but roots[length - 1] in the Outbox will remain zero.

4. Verify that the prover is in the set:

```solidity
getHasSubmitted(epoch, claim.proofLength, prover)
```

5. Ask the Portal to validate the prover-claim context:

```solidity
(messageContent, portalContext) = portal.validateProverClaimContext(claim.claimData);
```

For an Oxide-style Portal, this validation includes verifying the TEE signature associated with the withdrawal.

The Portal parses the Portal-specific claim data and returns the message content and the prover reward context.

The Pool reconstructs the standard `L2ToL1Msg` envelope from registered Portal metadata, then checks the Portal-confirmed reward context:

```solidity
message = L2ToL1Msg({
  sender: L2Actor({actor: portal.l2Bridge, version: ROLLUP_VERSION}),
  recipient: L1Actor({actor: portal, chainId: block.chainid}),
  content: messageContent
});

require(portalContext == claim.subsidyContext);
```

6. Verify that the reconstructed message was inserted into the Outbox at the claimed epoch and leaf, and that the leaf belongs to the claimed checkpoint:

```solidity
OUTBOX.verifyMembership(message, Epoch.wrap(epoch), claim.subsidyContext.messageLeafIndex, claim.path);
require(checkpointNumberForLeaf(claim.subsidyContext.messageLeafIndex) == claim.subsidyContext.checkpointNumber);
```

### Reward Attribution

1. Retrieve the reward bucket:

```solidity
subEpoch = RewardLib.subEpoch[claim.proofLength]
```

2. Compute prover's share:

```text
proverShareFraction = subEpoch.shares[prover] / subEpoch.summedShares;
```

3. Split the reward proportionally:

```text
claimableTip = proverTip * proverShareFraction
claimableSubsidy = extraProverSubsidy * proverShareFraction
```

### Claim Tracking

The Pool is tied to a specific Rollup/Outbox version, so it can compute the same leaf id as the Outbox, which is unique within an epoch:

```solidity
leafId = computeLeafId(message, claim.subsidyContext.messageLeafIndex);
```

The Pool tracks claims per `(portal, epoch, leafId, prover)`:

```solidity
mapping(address portal => mapping(uint256 epoch => mapping(bytes32 leafId => mapping(address prover => bool)))) claimed;
```

This prevents the same prover from claiming the same withdrawal reward more than once, while still allowing multiple provers with shares in the eligible reward bucket to claim their proportional rewards. Including `portal` prevents one Portal from invalidating another Portal's message or colliding with another Portal's `leafId`.

Prover reward claims are independent of the withdrawal finalization path. If the owner finalizes directly through the Portal, eligible provers can still claim the prover tip because the proof already made the withdrawal consumable.

### Batch Processing

After each successful claim, accumulate tips and subsidies separately:

```solidity
totalTip += claimableTip;
totalSubsidy += claimableSubsidy;
```

After the batch:

Portal releases user-funded prover tips:

```solidity
portal.release(totalTip, prover);
```

SubsidyManager releases prover subsidies:

```solidity
subsidyManager.release(token, totalSubsidy, prover);
```

### Optional First-Prover Capture

A prover can optionally prove that it was the first prover to submit a proof for a given epoch and proof length. This is an atomic route that uses transient storage, so both calls must happen in the same transaction as the proof submission:

```text
Pool.prepareFirstProver(epoch, L, prover)
Rollup.submitEpochRootProof(...)
Pool.recordFirstProver(epoch, L, prover)
```

`prepareFirstProver` checks that no proof of length `L` has been submitted yet:

```solidity
require(subEpoch[L].summedShares == 0);
tstore(firstProverKey(epoch, L, prover), true);
```

`recordFirstProver` checks that the transient flag was set, that the prover submitted the proof, and that no first prover has already been recorded:

```solidity
require(tload(firstProverKey(epoch, L, prover)) == true);
require(getHasSubmitted(epoch, L, prover));
require(firstProvers[epoch][L] == 0);
firstProvers[epoch][L] = prover;
```

If `firstProvers[epoch][L]` is set, that prover is entitled to the full prover tip and prover subsidy for withdrawals whose eligible reward bucket is `L`. Other provers at the same length cannot claim a share of those rewards.

This route is optional. If the first prover does not use it before submitting the proof, later provers cannot retroactively mark themselves as first because `subEpoch[L].summedShares` is already non-zero. In that case, prover rewards for length `L` fall back to the normal pro-rata split by shares.

---

## Processor Flow

Processors monitor withdrawal logs and wait until the relevant message becomes consumable from the Outbox.

For each candidate withdrawal, the processor:

1. retrieves the withdrawal log
2. reconstructs the portal-specific withdrawal content and verifies that an L2->L1 message was emitted in the same transaction
3. gathers the data required by the Portal. For an Oxide-style Portal, this includes:
   - a TEE signature confirming the withdrawal is valid
   - membership hints from the node proving message inclusion
4. estimates processor reward and gas cost
5. submits a batch to the Pool once processing is profitable

See [Processor Economics](#processor-economics) for how profitability is estimated.

### Pool APIs

```solidity
struct RewardContext {
  bytes4 operationSelector;
  uint256 epochNumber;
  uint256 checkpointNumber;
  uint256 messageLeafIndex;
  uint256 tip;
}

struct ProcessWithdrawalRequest {
  bytes processData;
  RewardContext subsidyContext;
}

function processWithdrawals(
  address portal,
  address subsidyManager,
  ProcessWithdrawalRequest[] calldata withdrawals,
  uint256 minProcessorReward
) external;

function processWithdrawalsAllowingSkip(
  address portal,
  address subsidyManager,
  ProcessWithdrawalRequest[] calldata withdrawals,
  uint256 minProcessorReward
) external returns (ProcessResult[] memory results);
```

All withdrawals in a batch target the same Portal/token and use the same caller-selected SubsidyManager. If a processor wants to process withdrawals for multiple tokens or through multiple SubsidyManagers, it calls the Pool once per Portal/token/SubsidyManager combination.

`processData` is interpreted only by the Portal.

`minProcessorReward` is the processor's per-withdrawal minimum.

### Processing Steps

For each withdrawal:

1. Query subsidy from the SubsidyManager before calling the Portal:

```solidity
extraProcessorSubsidy = subsidyManager.withdrawalSubsidy(subsidyContext, totalProcessorSubsidy);
```

The Pool maintains `totalProcessorSubsidy` while processing the batch and passes the current accumulated subsidy amount to the SubsidyManager.

The SubsidyManager uses the context to determine the subsidy amount. See [Subsidy Model](#subsidy-model) for policy details.

2. Pre-check the processor's per-withdrawal minimum using the context tip:

```text
expectedProcessorReward = subsidyContext.tip + extraProcessorSubsidy
```

```solidity
require(expectedProcessorReward >= minProcessorReward);
```

For `processWithdrawals`, failure reverts the whole batch.

For `processWithdrawalsAllowingSkip`, failure skips the current withdrawal and continues processing the rest of the batch without calling the Portal.

The Pool later checks the processor-supplied context against the values returned by `portal.processWithdrawal` and reverts the whole batch if they do not match.

3. Call Portal:

```solidity
portalContext = portal.processWithdrawal(withdrawal.processData);
```

If called from `processWithdrawalsAllowingSkip`, the Pool catches Portal reverts and skips the failed withdrawal.

4. Enforce that the Portal-confirmed facts match the subsidy context:

```solidity
require(portalContext == subsidyContext);
```

5. Accumulate processor tips and subsidies separately:

```solidity
totalProcessorTip += portalContext.tip;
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

## Portal Responsibilities

The Pool talks to each Portal through a generic tipped-Portal interface:

```solidity
interface ITippedPortal {
  function token() external view returns (IERC20);
  function l2Bridge() external view returns (bytes32);
  function pool() external view returns (address);
  function processWithdrawal(bytes calldata processData) external returns (RewardContext memory portalContext);
  function validateProverClaimContext(bytes calldata claimData) external view returns (bytes32 messageContent, RewardContext memory portalContext);
  function release(uint256 amount, address to) external;
}
```

Withdrawal processing and prover-claim context construction are Portal-specific. Both return a Portal-confirmed `RewardContext`. `validateProverClaimContext` validates Portal-specific claim data and returns the message content.

For an Oxide-style Portal, `processWithdrawal` dispatches based on the first 4 bytes of `processData`, decodes the remaining bytes, and calls the corresponding function. `validateProverClaimContext` returns the same message content the Portal uses for normal withdrawal processing.

The Portal transfers the recipient amount with tips deducted:

```text
recipientAmount = amount - processorTip - proverTip
```

The Portal releases user-funded tips through Pool-authorized reward paths. Processor tips are released during Pool processing; prover tips remain in Portal escrow until claimed by eligible provers:

```solidity
function release(uint256 amount, address to) external {
  require(msg.sender == pool);
  UNDERLYING.safeTransfer(to, amount);
}
```

The Portal does not determine subsidy amounts. Subsidy policy and subsidy funds are managed by the SubsidyManager.

### Direct Call Rule

Direct calls to the Portal are allowed only for zero-processor-tip withdrawals:

```solidity
if (msg.sender != pool) {
  require(processorTip == 0);
}
```

| Case                            | Allowed |
| ------------------------------- | ------- |
| direct + no tips                | ✅      |
| direct + non-zero processor tip | ❌      |
| direct + non-zero prover tip    | ✅      |
| pool + any tips                 | ✅      |

This allows direct owner finalization when no processor reward is owed. Non-zero processor tips must go through the Pool so processor reward accounting and subsidy handling cannot be bypassed.

Note that direct execution does not entitle the caller to the prover tip. Prover tips remain claimable by eligible provers.

---

## Subsidy Model

### Funding

Subsidies are funded by SubsidyManager contracts. The Pool is not bound to a single SubsidyManager; processors and provers choose which SubsidyManager to use for each batch.

Subsidy funds are held in the selected SubsidyManager, not in the Portal or Pool. This keeps Portal accounting focused on custody and user-funded tips and lets different subsidy providers coexist.

The Pool does not guarantee the correctness, solvency, or behavior of a selected SubsidyManager. Callers are responsible for selecting a SubsidyManager they trust to calculate and release subsidies correctly.

### Subsidy Allocation

Subsidy allocation is coordinated by the Pool during batch processing. The processor or prover passes a SubsidyManager address and subsidy context to the Pool, and the Pool passes that context to the selected SubsidyManager. Subsidy release happens only after the Portal successfully accepts the withdrawal or validates the prover claim.

The Pool maintains the running subsidy total already allocated in the current batch:

```solidity
uint256 totalProcessorSubsidy;
```

The selected SubsidyManager uses the running subsidy total to determine how much budget remains for the current batch. It may also use `operationSelector`, `epochNumber`, `checkpointNumber`, and the caller-supplied tip for contextual policy, such as age-based subsidies, migration support, or incident response for a known checkpoint range. These values are policy inputs, not independent validity proofs. If the remaining budget is not enough to pay the full configured subsidy for the current withdrawal or claim, the selected SubsidyManager returns zero rather than a partial subsidy.

### Example Subsidy Policy

One possible SubsidyManager policy is a capped top-up to configured target rewards. This is not enforced by the Pool; it is only an example of how a selected SubsidyManager can decide how much subsidy to return.

For processor rewards, the policy can top up the user-funded processor tip to a target, subject to a per-operation cap:

```solidity
targetReward = targetProcessorReward[portal][operationSelector]

extraProcessorSubsidy =
  min(
    max(0, targetReward - processorTip),
    maxProcessorSubsidy[portal][operationSelector]
  )
```

Under this policy, the selected SubsidyManager only pays what is needed to bring the processor reward up to the target, subject to the configured cap and available budget.

If the SubsidyManager increases the target after a withdrawal was created, older withdrawals can receive a higher subsidy if budget and caps allow it. If the selected SubsidyManager does not fund the difference, the withdrawal is still processable by any processor willing to accept the lower reward.

For prover rewards, the same policy can top up the withdrawal's total prover reward bucket, not each prover individually. The resulting reward is split pro rata using the same `shares / summedShares` ratio (`proverShareFraction`) as the user-funded prover tip:

```solidity
proverSubsidy =
  min(
    max(0, targetProverReward[portal][operationSelector] - proverTip),
    maxProverSubsidy[portal][operationSelector]
  )

claimable = proverSubsidy * proverShareFraction
```

An example SubsidyManager using this policy configures:

- `targetProcessorReward[portal][operationSelector]`
- `maxProcessorSubsidy[portal][operationSelector]`
- `targetProverReward[portal][operationSelector]`
- `maxProverSubsidy[portal][operationSelector]`

### Guarantees

- User-funded tips are committed in the portal-specific withdrawal message content.
- Subsidies are optional and depend on the selected SubsidyManager's policy and available budget.
- Processors can enforce their minimum acceptable reward through `minProcessorReward`.
- Provers can enforce their minimum acceptable claim through `minProverReward`.

### Processor Reward Target Handling

Processor reward targets are subsidy-policy inputs, not Pool-level validity rules.

The Pool asks the selected SubsidyManager for the extra subsidy, then enforces only the processor's chosen `minProcessorReward`. If the user-funded tip plus returned subsidy is below the target, the Pool still allows the withdrawal to be processed as long as it satisfies `minProcessorReward`.

This avoids stranding low-tip withdrawals. A SubsidyManager can refuse to subsidize them by returning zero subsidy, but it does not prevent a processor from processing them voluntarily.

---

## Processor Economics

For a processor to profit from processing withdrawals, the expected processor reward should exceed the batch processing cost.

For each successfully processed withdrawal:

```text
processorReward = processorTip + extraProcessorSubsidy
```

For a batch:

```text
expectedReward = sum(processorTip + extraProcessorSubsidy)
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

## Prover Economics

For a prover to profit from submitting an early partial proof, the expected reward should exceed the proof submission and claim costs.

For a candidate proof length `L`, the prover first determines which withdrawals would become eligible for rewards if that proof were submitted.

Withdrawals that are already covered by an earlier eligible proof length do not contribute reward to length `L`.

The maximum claimable reward for a proof length is:

```text
maximumClaimableReward = sum(proverTip + extraProverSubsidy)
```

over withdrawals whose eligible reward bucket would be `L`.

The prover should then estimate its share of that reward:

```text
existingShares = RewardLib.subEpoch[L].summedShares
myShares = shares contributed by the new proof
expectedShareFraction = myShares / (existingShares + myShares)
expectedReward = expectedShareFraction * maximumClaimableReward
```

The proof is profitable when:

```text
expectedReward > proofSubmissionCost + claimCost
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

Note that the exact claim amount cannot be known in advance. Additional provers may submit proofs of the same eligible length before the epoch closes, increasing `summedShares` and reducing each prover's eventual reward share.

---

## Setup

Deployment order:

1. Deploy the Pool.
2. Deploy the Portal, setting the Pool address as an immutable constructor argument.
3. Register the Portal in the Pool.
4. Deploy one or more SubsidyManagers.
5. Configure subsidy policy and fund the SubsidyManagers that processors and provers may choose to use.

During Portal registration, the Pool enforces the one-Portal-per-token invariant.

The Pool reads the Portal's underlying token and L2 bridge:

```solidity
IERC20 token = portal.token();
bytes32 l2Bridge = portal.l2Bridge();
```

Then it verifies:

```solidity
require(address(token) != address(0), InvalidToken());
require(l2Bridge != bytes32(0), InvalidL2Bridge());
require(address(portalFor[token]) == address(0), PortalAlreadyRegisteredForToken());
require(portal.tipPool() == address(this), WrongTipPool());
```

If these checks pass, the Pool caches:

```solidity
portalFor[token] = portal;
tokenOf[portal] = token;
l2BridgeOf[portal] = l2Bridge;
isRegistered[portal] = true;
```

This gives the system the invariant:

- token -> at most one registered Portal
- Portal -> exactly one underlying token
- Portal -> exactly one registered L2 bridge

The `portal.tipPool() == address(this)` check is only required at registration. During processing, the Portal itself enforces that only its configured Pool can call privileged functions.

---

## Oxide-Style Portal

An Oxide-style Portal can use Atlatl by adapting each Portal operation to the generic Pool interface. The Pool receives encoded `processData`, and the Portal decodes and validates the operation-specific payload and returns the matching subsidy context.

Atlatl treats these as withdrawal-like operations with two incentive shapes.

### Operations With Prover Incentives

Normal withdrawals and `refundWithdrawal` are backed by L2 -> L1 withdrawal messages. These messages become consumable only after the relevant epoch or partial epoch proof has been submitted, so they can carry both processor and prover incentives:

- `withdraw`
- `refundWithdrawal`

For these operations, Atlatl can pay:

- a processor reward for finalizing the message on L1
- a prover reward for the proof that first made the message consumable

`refundWithdrawal` follows the same incentive shape as a normal withdrawal. It is used after the Portal is frozen, but it still depends on a proven pre-freeze withdrawal message.

### Operations Without Prover Incentives

The other Oxide refund paths do not need a prover incentive because they are not made consumable by a new partial epoch proof:

- `refundFrozenNotes`
- `refundFrozenDeposit`
- `refundUnprocessedDeposit`

These operations only need processor incentives. The processor submits the Portal-specific payload through Atlatl, the Portal verifies the relevant refund proof and membership data, and the Pool asks the Portal and SubsidyManager to release the processor tip and any processor subsidy.

These refund flows require private witnesses. The users have to generate the proof and obtain the TEE signature themselves. They then publish a bundle containing the operation selector, recipient, amount, processor tip, refund-specific public inputs, proof data, and TEE signature. Anyone with access to the bundle can submit it through the Pool.

### Refund Bundle Marketplace

A component can provide a marketplace or relay layer where users publish prepared refund bundles and processors discover profitable bundles to execute.

---

## Tasks

- Update withdrawal content and message encoding.
  - The Oxide-style tipped-withdrawal payload with processor and prover tips.
- Implement Portal withdrawal dispatch.
  - Support regular withdrawals.
  - Support `refundWithdrawal`.
  - Support refunds with Noir proofs: `refundFrozenNotes`, `refundFrozenDeposit`, and `refundUnprocessedDeposit`
    - Add processor tip to the public inputs.
- Implement Portal prover claim dispatch.
  - Support regular withdrawals and `refundWithdrawal`.
  - Check the TEE signature required by those flows.
  - Return message content and the Portal-confirmed `RewardContext`.
- Implement Pool registration.
  - Register one Portal per token.
  - Cache token-to-Portal, Portal-to-token, and Portal-to-L2-bridge mappings.
  - Check that the Portal points back to the Pool.
- Implement Pool batch withdrawal processing.
  - Query processor subsidies before calling the Portal.
  - Enforce `minProcessorReward` before Portal calls.
  - Compare Portal-returned context against processor-supplied context.
  - Batch-release processor tips and subsidies after successful processing.
- Implement Pool batch prover claims.
  - Query prover subsidies and enforce `minProverReward` before continuing.
  - Call `validateProverClaimContext`, reconstruct the `L2ToL1Msg`, and compare the returned `RewardContext` against the caller-supplied context.
  - Verify the `L2ToL1Msg` is included in the claimed Outbox leaf/checkpoint.
  - Validate shortest-proof eligibility and prover shares.
  - Compute `leafId` and track claims by `(portal, epoch, leafId, prover)`.
  - Batch-release prover tips and subsidies after successful claims.
- Create an example SubsidyManager.
  - Support processor and prover reward targets.
  - Enforce per-token, per-operation caps and budgets.
  - Return zero subsidy when budget is not enough.
- Add processor batch withdrawal processing script.
  - Discover executable withdrawals.
  - Estimate profitability.
  - Submit profitable batches through the Pool with the chosen SubsidyManager.
- Add processor batch refunds processing script.
  - Assume user supplied refund bundles are provided.
  - Estimate profitability.
  - Submit profitable batches through the Pool with the chosen SubsidyManager.
- Add prover early-submit script.
  - Estimate rewards for candidate proof lengths.
  - Estimate profitability.
  - Submit early proofs when profitable.
- Add prover claim script.
  - Estimate rewards for previously submitted proof lengths.
  - Submit profitable claim batches through the Pool with the chosen SubsidyManager.
- Define subsidy policy.
  - Meter gas costs
  - Choose initial target reward and cap for each operation.
  - Define budget refill, exhaustion, and monitoring behavior.

| Task                | 0   | 1   | 2   | 3     | 4     |
| ------------------- | --- | --- | --- | ----- | ----- |
| Withdrawal content  | █   |     |     |       |       |
| Portal withdrawal   |     | ██  |     |       |       |
| Portal prover claim |     | ██  |     |       |       |
| Pool registration   |     | ██  |     |       |       |
| Pool withdrawals    |     | ██  |     |       |       |
| Pool prover claims  |     | ██  |     |       |       |
| SubsidyManager      |     | ██  |     |       |       |
| Early submit script |     |     | ███ |       |       |
| Processor script    |     |     | ███ |       |       |
| Prover script       |     |     | ███ |       |       |
| Integration         |     |     | ███ | █████ |       |
| Testing             |     |     |     | █████ | █████ |
| Subsidy Policy      |     |     | ███ | █████ | █████ |

- 0: hour 1
- 1: Day 1 - 2
- 2: Day 3 - 5
- 3: Day 6 - 10
- 4: Day 11 - 15
