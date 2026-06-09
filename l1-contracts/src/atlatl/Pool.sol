// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ITippedPortal} from "./interfaces/ITippedPortal.sol";
import {SubsidyManager} from "./SubsidyManager.sol";

/**
 * @title Pool
 * @notice Atlatl reward Pool. Permissionless processor and prover entry point for tipped
 *         withdrawal-shaped operations on any registered Portal.
 *
 *         One Portal per underlying ERC20 — governance registers each Portal before processors
 *         or provers can target it, and the Pool refuses double-registration so two Portals
 *         can't claim the same token's escrow rail.
 *
 *         The Pool never inspects the Portal-specific withdrawal payload. The caller passes
 *         `processData` opaquely; the Portal validates the bytes and returns a Portal-confirmed
 *         reward context the Pool checks against the caller-supplied subsidy context.
 */
contract Pool is Ownable {
  /// @notice SubsidyManager the Pool consults for per-message processor subsidies. Settled per
  ///         batch through `subsidyManager.release`.
  SubsidyManager public immutable SUBSIDY_MANAGER;

  /// @notice Registered Portal for each underlying token. At most one Portal per token.
  mapping(IERC20 token => ITippedPortal portal) public $portalFor;
  /// @notice Underlying token of each registered Portal, cached at registration so processing
  ///         doesn't have to re-read the Portal's `UNDERLYING()` every batch.
  mapping(ITippedPortal portal => IERC20 token) public $tokenOf;
  /// @notice Whether a Portal has been registered. Separate from `$tokenOf` so callers don't
  ///         have to compare to `IERC20(address(0))` to detect "not registered".
  mapping(ITippedPortal portal => bool registered) public $isRegistered;

  /// @notice Emitted when governance registers a Portal/token pair. Always emitted exactly once
  ///         per Portal — re-registration reverts.
  event PortalRegistered(address indexed portal, address indexed token);
  /// @notice Emitted at the end of `processWithdrawals` / `processWithdrawalsAllowingSkip` with
  ///         the totals settled to `processor`. `totalProcessorTip` comes out of the Portal's
  ///         escrow; `totalProcessorSubsidy` comes out of the SubsidyManager.
  event WithdrawalsProcessed(
    address indexed portal,
    address indexed processor,
    uint256 successCount,
    uint256 totalProcessorTip,
    uint256 totalProcessorSubsidy
  );

  /// @notice Raised when a Portal claims `address(0)` as its underlying — registration would
  ///         leave the Pool unable to route releases.
  error InvalidToken();
  /// @notice Raised when the underlying token already maps to a different (registered) Portal.
  error PortalAlreadyRegisteredForToken();
  /// @notice Raised when the Portal's `POOL()` doesn't match this contract — the Portal would
  ///         reject any tipped finalisation we submit on its behalf.
  error WrongRewardPool();
  /// @notice Raised when batch processing is called for a Portal that was never registered.
  error PortalNotRegistered();
  /// @notice Raised in the strict path when a withdrawal's processor reward (tip + subsidy) is
  ///         below the per-batch `_minProcessorReward` the processor demanded.
  error ProcessorRewardBelowFloor();
  /// @notice Raised when the Portal-returned context does not match the caller-supplied subsidy
  ///         context. Either the caller misreported the operation or the Portal accepted a
  ///         different anchor than the caller advertised.
  error ContextMismatch();

  /// @notice Per-withdrawal Pool input. `processData` is opaque to the Pool and forwarded to the
  ///         Portal; `subsidyContext.tip` is the processor's advertised tip, used to query subsidy
  ///         policy and gate against the processor's `minProcessorReward` before the Portal call.
  ///         The Pool reverts the batch if the Portal-returned context disagrees.
  struct ProcessWithdrawalRequest {
    bytes processData;
    ITippedPortal.RewardContext subsidyContext;
  }

  /// @notice Per-entry outcome from the allow-skip path. `success == false` means the entry
  ///         failed the min-reward gate, the Portal call itself, or another precondition and was
  ///         skipped without aborting the batch.
  struct ProcessResult {
    bool success;
  }

  constructor(SubsidyManager _subsidyManager, address _owner) Ownable(_owner) {
    SUBSIDY_MANAGER = _subsidyManager;
  }

  // ─── registration ───

  /**
   * @notice Bind `_portal` to its underlying ERC20 so processors and provers can target it
   *         through this Pool. Reverts if the Portal points at a different Pool, claims the zero
   *         token, or shares a token with an already-registered Portal.
   */
  function registerPortal(ITippedPortal _portal) external onlyOwner {
    IERC20 token = _portal.UNDERLYING();
    require(address(token) != address(0), InvalidToken());
    require(address($portalFor[token]) == address(0), PortalAlreadyRegisteredForToken());
    require(_portal.POOL() == address(this), WrongRewardPool());

    $portalFor[token] = _portal;
    $tokenOf[_portal] = token;
    $isRegistered[_portal] = true;

    emit PortalRegistered(address(_portal), address(token));
  }

  // ─── processor flow ───

  /**
   * @notice Strict batch: every withdrawal in `_withdrawals` must clear `_minProcessorReward`,
   *         the Portal call, and the context-match check. Any failure reverts the whole batch.
   *         Settlement happens once at the end — accumulated processor tips ship out of the
   *         Portal's escrow and accumulated subsidy ships out of the SubsidyManager, both to
   *         `msg.sender`.
   * @param _portal Portal handling these withdrawals. Must be registered.
   * @param _withdrawals Per-withdrawal opaque payload + processor-supplied subsidy context.
   * @param _minProcessorReward Per-withdrawal floor the processor demands on `tip + subsidy`.
   */
  function processWithdrawals(
    address _portal,
    ProcessWithdrawalRequest[] calldata _withdrawals,
    uint256 _minProcessorReward
  ) external {
    ITippedPortal portal = ITippedPortal(_portal);
    require($isRegistered[portal], PortalNotRegistered());
    IERC20 token = $tokenOf[portal];

    uint256 totalProcessorTip = 0;
    uint256 totalProcessorSubsidy = 0;

    for (uint256 i = 0; i < _withdrawals.length; i++) {
      ProcessWithdrawalRequest calldata w = _withdrawals[i];

      uint256 subsidy = SUBSIDY_MANAGER.withdrawalSubsidy(_portal, w.subsidyContext, totalProcessorSubsidy);
      uint256 processorReward = w.subsidyContext.tip + subsidy;
      require(processorReward >= _minProcessorReward, ProcessorRewardBelowFloor());

      ITippedPortal.RewardContext memory portalContext = portal.processWithdrawal(w.processData);
      require(_contextsMatch(portalContext, w.subsidyContext), ContextMismatch());

      totalProcessorTip += portalContext.tip;
      totalProcessorSubsidy += subsidy;
    }

    _settleProcessor(portal, token, totalProcessorTip, totalProcessorSubsidy);
    emit WithdrawalsProcessed(_portal, msg.sender, _withdrawals.length, totalProcessorTip, totalProcessorSubsidy);
  }

  /**
   * @notice Best-effort batch: withdrawals that fail the min-reward gate or the Portal call are
   *         skipped; a context mismatch reverts the whole batch instead — it means the caller
   *         and the Portal disagreed on the operation anchor, which is a structural error rather
   *         than a per-withdrawal failure.
   */
  function processWithdrawalsAllowingSkip(
    address _portal,
    ProcessWithdrawalRequest[] calldata _withdrawals,
    uint256 _minProcessorReward
  ) external returns (ProcessResult[] memory results) {
    ITippedPortal portal = ITippedPortal(_portal);
    require($isRegistered[portal], PortalNotRegistered());
    IERC20 token = $tokenOf[portal];

    results = new ProcessResult[](_withdrawals.length);

    uint256 totalProcessorTip = 0;
    uint256 totalProcessorSubsidy = 0;
    uint256 successCount = 0;

    for (uint256 i = 0; i < _withdrawals.length; i++) {
      ProcessWithdrawalRequest calldata w = _withdrawals[i];

      uint256 subsidy = SUBSIDY_MANAGER.withdrawalSubsidy(_portal, w.subsidyContext, totalProcessorSubsidy);
      uint256 processorReward = w.subsidyContext.tip + subsidy;
      if (processorReward < _minProcessorReward) {
        continue;
      }

      try portal.processWithdrawal(w.processData) returns (ITippedPortal.RewardContext memory portalContext) {
        require(_contextsMatch(portalContext, w.subsidyContext), ContextMismatch());
        results[i].success = true;
        successCount++;
        totalProcessorTip += portalContext.tip;
        totalProcessorSubsidy += subsidy;
      } catch {
        // skip, leave results[i].success = false
      }
    }

    _settleProcessor(portal, token, totalProcessorTip, totalProcessorSubsidy);
    emit WithdrawalsProcessed(_portal, msg.sender, successCount, totalProcessorTip, totalProcessorSubsidy);
  }

  // ─── internals ───

  /// @dev Drain the per-batch processor totals to `msg.sender`. Guarded so the Pool only touches
  ///      each rail when there's something to ship.
  function _settleProcessor(ITippedPortal _portal, IERC20 _token, uint256 _totalTip, uint256 _totalSubsidy) internal {
    if (_totalTip > 0) {
      _portal.release(_totalTip, msg.sender);
    }
    if (_totalSubsidy > 0) {
      SUBSIDY_MANAGER.release(_token, _totalSubsidy, msg.sender);
    }
  }

  function _contextsMatch(ITippedPortal.RewardContext memory _a, ITippedPortal.RewardContext calldata _b)
    internal
    pure
    returns (bool)
  {
    return _a.operationSelector == _b.operationSelector && _a.epochNumber == _b.epochNumber
      && _a.checkpointNumber == _b.checkpointNumber && _a.messageLeafIndex == _b.messageLeafIndex && _a.tip == _b.tip;
  }
}
