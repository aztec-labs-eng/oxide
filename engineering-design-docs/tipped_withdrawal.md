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
  uint256 pathLength;
  uint256 tip;
  bytes policyData;
}

struct ProverClaim {
  bytes claimData;
  bytes32[] path;
  uint256 proofLength;
  RewardContext subsidyContext;
}

struct RewardFloors {
  uint256 perOp;
  uint256 batch;
}

function processProverClaims(
  address portal,
  address subsidyManager,
  ProverClaim[] calldata claims,
  RewardFloors calldata floors
) external;

function processProverClaimsAllowingSkip(
  address portal,
  address subsidyManager,
  ProverClaim[] calldata claims,
  RewardFloors calldata floors
) external;
```

All claims in a batch target the same Portal/token and use the same caller-selected SubsidyManager. If a prover wants to claim rewards for multiple tokens or through multiple SubsidyManagers, it calls the Pool once per Portal/token/SubsidyManager combination.

The reward is paid to `msg.sender`, and the eligibility check requires `msg.sender` to be the prover the claim credits. Only the prover can consume its own claims: a claim is irreversibly marked spent when it settles, so if third parties could submit it they could burn the claim through a zero-paying SubsidyManager and zero floors, permanently denying the prover its subsidy.

`claimData` is interpreted only by the Portal. The caller-supplied `subsidyContext`, `proofLength`, and path are used by the Pool for the subsidy precheck and prover-eligibility checks. Before tracking the claim or releasing rewards, the Pool asks the Portal to reconstruct the authoritative reward context and requires it to match `subsidyContext`.

`floors.perOp` is the prover's per-claim floor on `tip + perOpSubsidy`; `floors.batch` is the prover's floor on the aggregate `sum(tip) + sum(perOpSubsidy) + batchSubsidy` for the whole batch. Both are enforced by the Pool.

### Prover Reward Precheck

Before calling the Portal, the Pool uses the caller-supplied `subsidyContext` to query the selected SubsidyManager and enforce the prover's per-claim floor.

The Pool maintains the running `totalProverSubsidy` while processing the batch and passes the current accumulated prover subsidy amount to the selected SubsidyManager.

```solidity
extraProverSubsidy = subsidyManager.proverSubsidy(
  portal,
  claim.subsidyContext,
  totalProverSubsidy
);

expectedClaim = claim.subsidyContext.tip + extraProverSubsidy;

require(expectedClaim >= floors.perOp);
```

For `processProverClaims`, failure reverts the whole batch.

For `processProverClaimsAllowingSkip`, failure skips the current claim and continues processing the rest of the batch without calling the Portal.

The precheck is only an early profitability and subsidy-policy input. If the Portal-returned context differs from `claim.subsidyContext`, both paths revert the whole batch: a mismatch means the caller and the Portal disagree on the operation anchor, which is a structural error rather than a per-claim failure the allow-skip path should silently swallow.

### Eligibility Rule

The Pool uses a first-capture-or-first-valid-claim model for prover rewards.

The recommended path is for a prover to capture the checkpoint with `prepareFirstProver` / `recordFirstProver` around the Rollup proof submission. For a given message, the controlling capture is the first captured checkpoint in the same epoch at or after the message checkpoint. That captured prover is the only prover allowed to claim the message's prover reward.

If no first-prover capture exists at or after the message checkpoint in the same epoch, any prover with an accepted proof that covers the withdrawal may claim. The first successful valid claim consumes the reward for that `(portal, epoch, leafId)`, so later claims for the same withdrawal are rejected. This fallback keeps rewards claimable when the first prover did not register, but it is a race and should not be the primary strategy for a prover submitting an early partial proof mainly to collect tips.

For a withdrawal at checkpoint position `P`, a supplied `proofLength` covers the withdrawal when:

```text
proofLength >= P
```

The claim's covered checkpoint range is:

```text
[messageCheckpointNumber, messageCheckpointNumber + (proofLength - P)]
```

The Pool first scans that covered range. If it finds a capture there, the first captured checkpoint wins and the claimant must be that captured prover.

If the covered range has no capture, the Pool scans the rest of the message's epoch. If it finds a later same-epoch capture, the claim is rejected; the claimant must either be the captured prover and claim with a long enough `proofLength`, or wait for the fallback path only when no same-epoch capture exists.

Example:

```text
Withdrawal position P = 10 (checkpoint = 40)
claim.proofLength = 12 (checkpoint = 42)
last checkpoint in epoch = 47
```

If checkpoint 42 was captured by prover A, and checkpoints 40 and 41 have no capture, prover A is eligible to claim; all other provers are rejected.

If prover A did not use the capture path, and instead checkpoint 45 was captured by another prover in the same epoch, then a `claim.proofLength = 12` claim covering checkpoints up to a lower checkpoint (like 42) is still rejected. The first-prover capture at checkpoint 45 has priority for all claims on checkpoints 40 through 45.

If no same-epoch capture exists at or after checkpoint 40, any prover submitted a proof for checkpoints 40–47 may claim the reward.

### Eligibility Verification

1. Ask the Portal to validate the prover-claim context:

```solidity
(messageContent, operationSelector, tip, policyData) = portal.consumeProverClaimContext(claim.claimData);
```

For an Oxide-style Portal, this validation includes verifying the TEE signature associated with the withdrawal and marking the signature's `withdrawalId` as spent on the Portal's prover-claim spent set. The Portal parses the Portal-specific claim data and returns the message content plus the three fields it authoritatively owns for a prover claim.

The Pool assembles the full `RewardContext` locally, sourcing the Outbox anchor from its own view:

```solidity
portalContext = RewardContext({
  operationSelector: operationSelector,
  epochNumber: claim.subsidyContext.epochNumber,
  checkpointNumber: claim.subsidyContext.checkpointNumber,
  messageLeafIndex: claim.subsidyContext.messageLeafIndex,
  pathLength: claim.path.length,
  tip: tip,
  policyData: policyData
});
```

2. Verify that the reconstructed message was inserted into the Outbox at the claimed epoch and leaf:

```solidity
message = L2ToL1Msg({
  sender: L2Actor({actor: portal.l2Bridge, version: ROLLUP_VERSION}),
  recipient: L1Actor({actor: portal, chainId: block.chainid}),
  content: messageContent
});

MerkleLib.verifyMembership(path, hash(message), messageLeafIndex, epochRoot);
```

3. Derive the checkpoint index from `claim.subsidyContext.messageLeafIndex` within the epoch tree and verify that the leaf belongs to the claimed checkpoint:

```solidity
checkpointIndex = claim.subsidyContext.messageLeafIndex >> (claim.path.length - OUT_HASH_TREE_HEIGHT);
firstCheckpointInEpoch = claim.subsidyContext.checkpointNumber - checkpointIndex;
require(epochOf(firstCheckpointInEpoch) == claim.subsidyContext.epochNumber);
require(firstCheckpointInEpoch == INITIAL_CHECKPOINT_NUMBER || epochOf(firstCheckpointInEpoch - 1) < claim.subsidyContext.epochNumber);
```

The leaf index encodes both the checkpoint position inside the epoch out-hash tree and the message position below that checkpoint. Once the checkpoint index is derived from the high bits of the leaf index, subtracting it from `checkpointNumber` gives the candidate first checkpoint of the epoch. The Pool checks that this candidate is in the claimed epoch and that its predecessor is in an earlier epoch. That proves the candidate is the epoch boundary, so the derived checkpoint index and claimed `checkpointNumber` are bound to the same epoch layout that produced the Outbox root.

4. Validate the supplied `proofLength` and the claimant's eligibility. The claimant is the transaction sender:

```solidity
P = checkpointIndex + 1;
require(claim.proofLength >= P);

proofCheckpointNumber = messageCheckpointNumber + claim.proofLength - P;
require(epochOf(proofCheckpointNumber) == claim.subsidyContext.epochNumber);
```

`P` is the 1-indexed checkpoint position of the message inside the epoch. A proof of length below `P` cannot cover the message. The computed `proofCheckpointNumber` is the last checkpoint covered by the claimed proof; requiring it to remain in `claim.subsidyContext.epochNumber` prevents a prover from using a cross-epoch proof length or a later-epoch capture to claim a reward from this epoch.

```solidity
for checkpoint in [messageCheckpointNumber, proofCheckpointNumber] {
  firstProver = firstProvers[checkpoint];
  if (firstProver != address(0)) {
    require(firstProver == msg.sender);
    return;
  }
}
```

The first scan covers exactly the checkpoints made available by the claimed proof, starting at the message checkpoint. If any checkpoint in that range has a recorded first prover, the earliest such capture controls the reward and only that recorded prover may claim it. The function can return immediately because `recordFirstProver` already checked that the recorded prover submitted the proof for that captured checkpoint.

```solidity
maxCheckpointInEpoch = messageCheckpointNumber + MAX_CHECKPOINTS_PER_EPOCH - P;
for checkpoint in [proofCheckpointNumber + 1, maxCheckpointInEpoch] {
  firstProver = firstProvers[checkpoint];
  if (firstProver != address(0)) {
    require(epochOf(checkpoint) > claim.subsidyContext.epochNumber);
    break;
  }
}
```

If the claimed proof range has no capture, the Pool still has to check whether a later checkpoint in the same epoch was captured. A later same-epoch capture means the claimant used too short a `proofLength`; the captured prover must claim with a proof length that reaches that checkpoint. When the first recorded capture found is in a later epoch, the scan can stop because captures from later epochs do not control rewards for this message epoch.

```solidity
require(getHasSubmitted(epoch, claim.proofLength, msg.sender));
```

If no same-epoch first-prover capture controls the message, the fallback rule is first-valid-claim-wins. The claimant must still be a prover that the Rollup recorded for the claimed `(epoch, proofLength)`, so a random address cannot claim an uncaptured reward.

5. Check the Pool-assembled reward context against the caller-supplied view:

```solidity
require(portalContext == claim.subsidyContext);
```

### Reward Attribution

Each withdrawal prover reward is paid at most once.

For a successful claim, the claimant receives the full prover tip committed in the Portal message plus the full prover subsidy returned by the selected SubsidyManager:

```text
claimableTip = portalContext.tip
claimableSubsidy = extraProverSubsidy
```

If first-prover capture applies, only the controlling captured prover can receive that reward, and only through a claim whose `proofLength` covers the captured checkpoint. If no same-epoch capture applies at or after the message checkpoint, the reward goes to the first prover who submits a valid claim for the message.

### Claim Tracking

The Pool is tied to a specific Rollup/Outbox version, so it can compute a leaf id that is unique within an epoch:

```solidity
leafId = (1 << claim.path.length) + claim.subsidyContext.messageLeafIndex;
```

The Pool tracks claims per `(portal, epoch, leafId)`:

```solidity
mapping(address portal => mapping(uint256 epoch => mapping(uint256 leafId => bool))) claimed;
```

This prevents the same withdrawal prover reward from being released more than once. Including `portal` prevents one Portal from invalidating another Portal's message or colliding with another Portal's `leafId`.

Prover reward claims are independent of the withdrawal finalization path. If the owner finalizes directly through the Portal, eligible provers can still claim the prover tip because the proof already made the withdrawal consumable.

### Batch Processing

After each successful claim, accumulate tips and per-op subsidies separately:

```solidity
totalTip += claimableTip;
totalSubsidy += extraProverSubsidy;
```

After the per-claim loop, the Pool consults the SubsidyManager once more for a batch-level top-up (skipped when the batch has zero successful claims). The allow-skip path hands the SubsidyManager only the successful claims' contexts.

```solidity
if (successCount > 0) {
  totalSubsidy += subsidyManager.batchProverSubsidy(
    portal,
    successfulContexts,
    totalTip,
    totalSubsidy
  );
}
require(totalTip + totalSubsidy >= floors.batch);
```

Failure of the batch floor reverts the whole batch — even under `processProverClaimsAllowingSkip`, since the caller explicitly demanded an aggregate reward and a partial settlement below that floor is not what they asked for.

After the batch floor clears, settlement runs. Portal releases user-funded prover tips:

```solidity
portal.release(totalTip, msg.sender);
```

SubsidyManager releases prover subsidies (per-op sum plus batch top-up):

```solidity
subsidyManager.release(token, totalSubsidy, msg.sender);
```

### First-Prover Capture

A prover can register that they were the first to submit a checkpoint. This is the recommended path when claiming withdrawal prover tips is a main reason for submitting an early partial proof. The process is atomic and uses transient storage, so both Pool calls must occur in the same transaction as the proof submission:

```text
Pool.prepareFirstProver(checkpointNumber, prover)
Rollup.submitEpochRootProof(...)
Pool.recordFirstProver(checkpointNumber, proofLength, prover)
```

`prepareFirstProver` checks that the checkpoint has not yet been proven:

```solidity
require(rollup.getProvenCheckpointNumber < checkpointNumber);
tstore(firstProverKey(checkpointNumber, prover), true);
```

`recordFirstProver` checks that the transient flag was set, that the proven checkpoint just advanced to the captured checkpoint, and that no first prover has already been recorded for that checkpoint:

```solidity
require(tload(firstProverKey(checkpointNumber, prover)) == true);
require(rollup.getProvenCheckpointNumber == checkpointNumber);
require(getHasSubmitted(epoch, proofLength, prover));
require(firstProvers[checkpointNumber] == 0);
firstProvers[checkpointNumber] = prover;
```

If `firstProvers[checkpointNumber]` is set, that prover is entitled to the full prover tip and prover subsidy for withdrawals made available by that checkpoint. Other provers who submitted the same checkpoint cannot claim a share of those rewards.

If the first prover does not use it while submitting the proof, later provers cannot retroactively mark themselves as first, because the epoch has already progressed
past the checkpoint. In such cases, the prover rewards for that checkpoint may be claimed by another prover who is captured at a later checkpoint within the same epoch, or by whoever claims them first if no first-prover capture occurs.

It is in the prover's best interest to use the sandwich approach:

```text
prepareFirstProver
submitEpochRootProof
recordFirstProver
```

when claiming the tip is the main reason to submit an expensive partial proof early. If another prover already proved the checkpoint, `prepareFirstProver` fails before the epoch proof is submitted. That avoids spending the proof-submission gas only to discover later that the prover cannot claim the reward.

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
  uint256 pathLength;
  uint256 tip;
  bytes policyData;
}

struct ProcessWithdrawalRequest {
  bytes processData;
  RewardContext subsidyContext;
}

function processWithdrawals(
  address portal,
  address subsidyManager,
  ProcessWithdrawalRequest[] calldata withdrawals,
  RewardFloors calldata floors
) external;

function processWithdrawalsAllowingSkip(
  address portal,
  address subsidyManager,
  ProcessWithdrawalRequest[] calldata withdrawals,
  RewardFloors calldata floors
) external returns (ProcessResult[] memory results);
```

All withdrawals in a batch target the same Portal/token and use the same caller-selected SubsidyManager. If a processor wants to process withdrawals for multiple tokens or through multiple SubsidyManagers, it calls the Pool once per Portal/token/SubsidyManager combination.

`processData` is interpreted only by the Portal.

`floors.perOp` is the processor's per-withdrawal floor on `tip + perOpSubsidy`; `floors.batch` is the processor's floor on the aggregate `sum(tip) + sum(perOpSubsidy) + batchSubsidy` for the whole batch. Both are enforced by the Pool.

### Processing Steps

For each withdrawal:

1. Query subsidy from the SubsidyManager before calling the Portal:

```solidity
extraProcessorSubsidy = subsidyManager.withdrawalSubsidy(subsidyContext, totalProcessorSubsidy);
```

The Pool maintains `totalProcessorSubsidy` while processing the batch and passes the current accumulated subsidy amount to the SubsidyManager.

The SubsidyManager uses the context to determine the subsidy amount. See [Subsidy Model](#subsidy-model) for policy details.

2. Pre-check the processor's per-withdrawal floor using the context tip:

```text
expectedProcessorReward = subsidyContext.tip + extraProcessorSubsidy
```

```solidity
require(expectedProcessorReward >= floors.perOp);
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

After the per-withdrawal loop, the Pool consults the SubsidyManager once more for a batch-level top-up (skipped when the batch has zero successful withdrawals). The allow-skip path hands the SubsidyManager only the successful withdrawals' contexts.

```solidity
if (successCount > 0) {
  totalProcessorSubsidy += subsidyManager.batchWithdrawalSubsidy(
    portal,
    successfulContexts,
    totalProcessorTip,
    totalProcessorSubsidy
  );
}
require(totalProcessorTip + totalProcessorSubsidy >= floors.batch);
```

Failure of the batch floor reverts the whole batch — even under `processWithdrawalsAllowingSkip`, since the caller explicitly demanded an aggregate reward and a partial settlement below that floor is not what they asked for.

After the batch floor clears, settlement runs. Portal releases user-funded processor tips:

```solidity
portal.release(totalProcessorTip, msg.sender);
```

SubsidyManager releases processor subsidies (per-op sum plus batch top-up):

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
  function consumeProverClaimContext(bytes calldata claimData)
    external
    returns (bytes32 messageContent, bytes4 operationSelector, uint256 tip, bytes memory policyData);
  function release(uint256 amount, address to) external;
}
```

`policyData` is opaque bytes the Portal ABI-encodes for its subsidy manager. The Pool never interprets it — it only compares it byte-for-byte between the caller-advertised `subsidyContext.policyData` and the Portal-returned value. That keeps the generic Pool ABI free of Portal-shaped fields like "recipient" while still giving Portal-specific subsidy policies (e.g. the fixed-profit policy's zero-balance-recipient premium) authoritative Portal-side data.

Authority over `RewardContext` fields is split by what each side can independently verify:

- On the **withdrawal** rail, the Portal owns the whole context. It validates the TEE signature against a proven archive, runs the Outbox membership check itself against `processData.path`, and returns every field (including `policyData`) from the payload it just verified.
- On the **prover-claim** rail, the Portal owns only what the TEE-signed content commits to: `operationSelector`, `tip`, `policyData`. The Pool owns the Outbox anchor — `epochNumber`, `checkpointNumber`, `messageLeafIndex`, `pathLength` — because the current-outbox membership check is a Pool-side operation. The Pool builds the reward context by combining the Portal's return with its own view (sourcing the anchor from the caller-supplied `subsidyContext` and `pathLength` from `path.length`), and only then asserts it matches the caller's advertised `subsidyContext`.

`consumeProverClaimContext` validates Portal-specific claim data (e.g. an Oxide-style Portal checks the TEE signature) and returns the L2->L1 message content plus the three Portal-authoritative fields.

For an Oxide-style Portal, `processWithdrawal` dispatches based on the first 4 bytes of `processData`, decodes the remaining bytes, and calls the corresponding function. `consumeProverClaimContext` returns the same message content the Portal uses for normal withdrawal processing.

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

The Pool does not guarantee the correctness, solvency, or behavior of a selected SubsidyManager. Callers are responsible for selecting a SubsidyManager they trust to calculate and release subsidies correctly. This is safe because every entry point pays its rewards to the party that selected the manager — withdrawal batches pay `msg.sender`, deposit sweeps pay the relayer that chose the manager, and prover claims require `msg.sender` to be the eligible prover — so a bad manager choice only reduces the chooser's own reward and can never burn someone else's claim.

### Subsidy Allocation

Subsidy allocation is coordinated by the Pool during batch processing. The processor or prover passes a SubsidyManager address and subsidy context to the Pool, and the Pool passes that context to the selected SubsidyManager. Subsidy release happens only after the Portal successfully accepts the withdrawal or validates the prover claim.

The Pool maintains the running subsidy total already allocated in the current batch:

```solidity
uint256 totalProcessorSubsidy;
```

The selected SubsidyManager uses the running subsidy total to determine how much budget remains for the current batch. It may also use any field on the reward context for contextual policy: `operationSelector`, `epochNumber`, `checkpointNumber`, `messageLeafIndex`, `pathLength`, `tip`, plus whatever the Portal chose to encode into `policyData` (e.g. a `recipient` address the manager decodes to detect a cold-balance ERC-20 destination and price the extra SSTORE). Typical uses include age-based subsidies, migration support, incident response for a known checkpoint range, and gas-cost-aware pricing (`pathLength` is the depth of the Outbox membership check). These values are policy inputs, not independent validity proofs. If the remaining budget is not enough to pay the full configured subsidy for the current withdrawal or claim, the selected SubsidyManager returns zero rather than a partial subsidy.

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

For prover rewards, the same policy can top up the withdrawal's total prover reward. The subsidy is paid with the user-funded prover tip to the single prover who is eligible under the first-capture-or-first-valid-claim rule:

```solidity
proverSubsidy =
  min(
    max(0, targetProverReward[portal][operationSelector] - proverTip),
    maxProverSubsidy[portal][operationSelector]
  )

claimable = proverTip + proverSubsidy
```

An example SubsidyManager using this policy configures:

- `targetProcessorReward[portal][operationSelector]`
- `maxProcessorSubsidy[portal][operationSelector]`
- `targetProverReward[portal][operationSelector]`
- `maxProverSubsidy[portal][operationSelector]`

### Guarantees

- User-funded tips are committed in the portal-specific withdrawal message content.
- Subsidies are optional and depend on the selected SubsidyManager's policy and available budget.
- Processors can enforce a per-withdrawal floor and a batch-aggregate floor through `RewardFloors.perOp` and `RewardFloors.batch` respectively.
- Provers can enforce the same two floors through `RewardFloors.perOp` and `RewardFloors.batch` on the prover-claim rail.

### Processor Reward Target Handling

Processor reward targets are subsidy-policy inputs, not Pool-level validity rules.

The Pool asks the selected SubsidyManager for the extra subsidy, then enforces only the processor's chosen `RewardFloors.perOp` (and, at end of batch, `RewardFloors.batch`). If the user-funded tip plus returned subsidy is below the SubsidyManager's target, the Pool still allows the withdrawal to be processed as long as it satisfies the caller's floor.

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

The processor can enforce a per-withdrawal floor through `RewardFloors.perOp` and a batch-aggregate floor through `RewardFloors.batch`.

---

## Prover Economics

For a prover to profit from submitting an early partial proof, the expected reward should exceed the proof submission and claim costs. The economic model assumes the prover uses first-prover capture around the proof submission:

```text
prepareFirstProver
submitEpochRootProof
recordFirstProver
```

For a candidate proof length `L`, the prover determines which withdrawals have message checkpoints covered by that proof and whose controlling capture would be the prover's captured checkpoint. The prover can claim those withdrawals with a `proofLength` that reaches the captured checkpoint.

The maximum claimable reward for the captured proof is:

```text
maximumClaimableReward = sum(proverTip + extraProverSubsidy)
```

over withdrawals controlled by the prover's captured checkpoint.

The fallback first-valid-claim-wins path is ignored for planning purposes because it is race-prone and does not protect the prover's proof-submission cost.

The proof is profitable when:

```text
expectedReward > proofSubmissionCost + claimCost
```

where:

```text
proofSubmissionCost = gas_submitEpochRootProof * tokenPricePerGas
claimCost = gas_processProverClaims * tokenPricePerGas
```

Gas estimates:

```text
Rollup.submitEpochRootProof ≈ 1.8M gas
Pool.processProverClaims = TBD
```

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
  - Enforce `RewardFloors.perOp` per withdrawal and `RewardFloors.batch` on the aggregate.
  - Query the batch-level subsidy after the per-op loop.
  - Compare Portal-returned context against processor-supplied context.
  - Batch-release processor tips and subsidies after successful processing.
- Implement Pool batch prover claims.
  - Query prover subsidies and enforce `RewardFloors.perOp` per claim, `RewardFloors.batch` on the aggregate.
  - Call `consumeProverClaimContext`, reconstruct the `L2ToL1Msg`, and compare the returned `RewardContext` against the caller-supplied context.
  - Verify the `L2ToL1Msg` is included in the claimed Outbox leaf/checkpoint.
  - Validate first-prover capture eligibility, then fall back to first-valid-claim eligibility.
  - Compute `leafId` and track claims by `(portal, epoch, leafId)`.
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
