// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/**
 * @title ITippedPortal
 * @notice What a portal exposes to the Atlatl Pool. The Pool batches operations and pays out processor and prover
 *         rewards; the portal keeps custody of the token, verifies the operation, and owns its payload format.
 */
interface ITippedPortal {
  /**
   * @notice Reward terms the portal confirms for one processed operation.
   * @dev The Pool checks these against the caller-supplied `subsidyContext` and reverts the batch on mismatch, so
   *      the portal, not the caller, decides what an operation is worth.
   *      - `operationSelector`: 4-byte tag of the operation the reward is attributed to.
   *      - `epochNumber`: epoch the message was proven in.
   *      - `messageLeafIndex`, `pathLength`: position of the message in that epoch's outbox tree; the checkpoint
   *        index follows from them.
   *      - `tip`: processor or prover tip the operation commits to.
   *      - `policyData`: ABI-encoded portal-specific input for the subsidy manager.
   */
  struct RewardContext {
    bytes4 operationSelector;
    uint256 epochNumber;
    uint256 messageLeafIndex;
    uint256 pathLength;
    uint256 tip;
    bytes policyData;
  }

  /// @notice ERC20 the portal escrows.
  /// @dev The Pool allows one portal per token and caches this at registration to route releases.
  /// @return The escrowed token.
  function UNDERLYING() external view returns (IERC20);

  /// @notice The only address allowed to process tipped operations and drain accrued tips.
  /// @dev Checked when the portal is registered with the Pool.
  /// @return The Pool address.
  function POOL() external view returns (address);

  /// @notice L2 portal this portal is paired with. Fixed for the life of the portal.
  /// @dev The Pool reads it to rebuild the `L2ToL1Msg` envelope a prover claim is made against.
  /// @return The L2 portal address.
  function L2_PORTAL() external view returns (bytes32);

  /// @notice Whether the portal is frozen.
  /// @dev Read by the withdrawal subsidy manager, which prices a frozen portal's operations as refunds.
  /// @return True once frozen.
  function $frozen() external view returns (bool);

  /// @notice Finalise one withdrawal-shaped operation. Pool only.
  /// @param _processData Portal-specific encoding of the operation to run.
  /// @return portalContext Reward terms the portal confirms, with `tip` the processor tip the operation commits to.
  function processWithdrawal(bytes calldata _processData) external returns (RewardContext memory portalContext);

  /// @notice Validate a prover claim and report what the portal says it is worth. Pool only.
  /// @dev `_epochNumber` and `_proofLength` are the outbox coordinates the claim advertises. The Pool binds them to
  ///      its own membership check, so the portal may use them without re-verifying.
  /// @param _claimData Portal-specific encoding of the claim.
  /// @param _epochNumber Epoch the claimed message was proven in.
  /// @param _proofLength Length of the outbox membership path for that epoch.
  /// @return messageContent Content of the L2->L1 message the claim is against.
  /// @return operationSelector 4-byte tag of the claimed operation.
  /// @return tip Prover tip the operation commits to.
  /// @return policyData ABI-encoded portal-specific input for the subsidy manager.
  function consumeProverClaimContext(bytes calldata _claimData, uint256 _epochNumber, uint256 _proofLength)
    external
    returns (bytes32 messageContent, bytes4 operationSelector, uint256 tip, bytes memory policyData);

  /// @notice Send escrowed underlying out of the portal. Pool only.
  /// @dev The portal does no accounting here; the Pool tracks what each processor and prover is owed.
  /// @param _amount Amount to send.
  /// @param _to Recipient.
  function release(uint256 _amount, address _to) external;
}
