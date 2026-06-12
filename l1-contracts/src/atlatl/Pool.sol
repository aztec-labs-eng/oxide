// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ISubsidyManager} from "./interfaces/ISubsidyManager.sol";
import {ITippedPortal} from "./interfaces/ITippedPortal.sol";
import {ProverClaimLib} from "./lib/ProverClaimLib.sol";

/**
 * @title Pool
 * @notice Atlatl reward Pool. Permissionless processor and prover entry point for tipped
 *         withdrawal-shaped operations on any registered Portal.
 *
 *         One Portal per underlying ERC20 — governance registers each Portal before processors
 *         or provers can target it, and the Pool refuses double-registration so two Portals
 *         can't claim the same token's escrow rail.
 *
 *         The Pool is tied to a specific Rollup/Outbox version so it can verify Outbox membership
 *         and compute the same per-epoch leaf id the Outbox itself nullifies on.
 */
contract Pool is Ownable {
  /// @notice Rollup the Pool reads checkpoint→epoch mappings from to bind a prover claim's
  ///         `(epochNumber, checkpointNumber)` to the position encoded in `messageLeafIndex`.
  IRollup public immutable ROLLUP;

  /// @notice Outbox the Pool checks message membership against during prover-claim verification.
  IOutbox public immutable OUTBOX;

  /// @notice Rollup version the Outbox-side `consume` path enforces on `L2ToL1Msg.sender.version`,
  ///         snapshot at construction. The Pool rebuilds the same envelope when verifying a prover
  ///         claim, so the version it stamps onto the rebuilt message must match.
  uint256 public immutable ROLLUP_VERSION;

  /// @notice Registered Portal for each underlying token. At most one Portal per token.
  mapping(IERC20 token => ITippedPortal portal) public $portalFor;
  /// @notice Underlying token of each registered Portal, cached at registration so processing
  ///         doesn't have to re-read the Portal's `UNDERLYING()` every batch.
  mapping(ITippedPortal portal => IERC20 token) public $tokenOf;
  /// @notice The prover who has already collected the reward for a given `(portal, epoch, leafId)`,
  ///         or `address(0)` if the tuple is still unclaimed. Mutated by `ProverClaimLib.verify` on
  ///         every successful claim.
  ///         TODO: Change it to track the claims per (portal, epoch, leafId, prover) to allow multiple claims per
  ///         message, once the Rollup exposes per-(epoch, length, prover) share data.
  mapping(address portal => mapping(uint256 epoch => mapping(uint256 leafId => address prover))) public $claimed;

  /// @notice Emitted when governance registers a Portal/token pair. Always emitted exactly once
  ///         per Portal — re-registration reverts.
  event PortalRegistered(address indexed portal, address indexed token);
  /// @notice Emitted at the end of `processWithdrawals` / `processWithdrawalsAllowingSkip` with
  ///         the totals settled to `processor`. `totalProcessorTip` comes out of the Portal's
  ///         escrow; `totalProcessorSubsidy` comes out of the SubsidyManager.
  event WithdrawalsProcessed(
    address indexed portal,
    address indexed subsidyManager,
    address indexed processor,
    uint256 successCount,
    uint256 totalProcessorTip,
    uint256 totalProcessorSubsidy
  );
  /// @notice Emitted at the end of `processProverClaims` with the totals settled to `prover`.
  ///         `totalProverTip` comes out of the Portal's escrow; `totalProverSubsidy` comes out of
  ///         the SubsidyManager.
  event ProverClaimsProcessed(
    address indexed portal,
    address indexed subsidyManager,
    address indexed prover,
    uint256 successCount,
    uint256 totalProverTip,
    uint256 totalProverSubsidy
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
  /// @notice Raised when the caller passes `address(0)` as the SubsidyManager. Every entry
  ///         point that touches subsidy needs a live SubsidyManager.
  error MissingSubsidyManager();
  /// @notice Raised in the strict path when a withdrawal's processor reward (tip + subsidy) is
  ///         below the per-batch `_minProcessorReward` the processor demanded.
  error ProcessorRewardBelowFloor();
  /// @notice Raised when the Portal-returned context does not match the caller-supplied subsidy
  ///         context. Either the caller misreported the operation or the Portal accepted a
  ///         different anchor than the caller advertised.
  error ContextMismatch();
  /// @notice Raised when a prover's per-claim reward is below the floor they demanded.
  error ProverRewardBelowFloor();
  /// @notice Raised when `tryProcessProverClaim` is invoked by a caller other than the Pool
  ///         itself. The function is only reachable through the skip-path's self-call.
  error NotSelf();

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

  modifier onlySelf() {
    require(msg.sender == address(this), NotSelf());
    _;
  }

  constructor(IRollup _rollup, address _owner) Ownable(_owner) {
    ROLLUP = _rollup;
    OUTBOX = _rollup.getOutbox();
    ROLLUP_VERSION = _rollup.getVersion();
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

    emit PortalRegistered(address(_portal), address(token));
  }

  // ─── processor flow ───

  /**
   * @notice Strict batch: every withdrawal in `_withdrawals` must clear `_minProcessorReward`,
   *         the Portal call, and the context-match check. Any failure reverts the whole batch.
   *         Settlement happens once at the end — accumulated processor tips ship out of the
   *         Portal's escrow and accumulated subsidy ships out of the caller-selected
   *         SubsidyManager, both to `msg.sender`.
   * @param _portal Portal handling these withdrawals. Must be registered.
   * @param _subsidyManager Caller-selected SubsidyManager to draw subsidy from for this batch.
   * @param _withdrawals Per-withdrawal opaque payload + processor-supplied subsidy context.
   * @param _minProcessorReward Per-withdrawal floor the processor demands on `tip + subsidy`.
   */
  function processWithdrawals(
    address _portal,
    ISubsidyManager _subsidyManager,
    ProcessWithdrawalRequest[] calldata _withdrawals,
    uint256 _minProcessorReward
  ) external {
    ITippedPortal portal = ITippedPortal(_portal);
    IERC20 token = $tokenOf[portal];
    require(address(token) != address(0), PortalNotRegistered());
    require(address(_subsidyManager) != address(0), MissingSubsidyManager());

    uint256 totalProcessorTip = 0;
    uint256 totalProcessorSubsidy = 0;

    for (uint256 i = 0; i < _withdrawals.length; i++) {
      ProcessWithdrawalRequest calldata w = _withdrawals[i];

      uint256 subsidy = _subsidyManager.withdrawalSubsidy(_portal, w.subsidyContext, totalProcessorSubsidy);
      uint256 processorReward = w.subsidyContext.tip + subsidy;
      require(processorReward >= _minProcessorReward, ProcessorRewardBelowFloor());

      ITippedPortal.RewardContext memory portalContext = portal.processWithdrawal(w.processData);
      _assertContextsMatch(portalContext, w.subsidyContext);

      totalProcessorTip += portalContext.tip;
      totalProcessorSubsidy += subsidy;
    }

    _settleTo(portal, _subsidyManager, token, msg.sender, totalProcessorTip, totalProcessorSubsidy);
    emit WithdrawalsProcessed(
      _portal, address(_subsidyManager), msg.sender, _withdrawals.length, totalProcessorTip, totalProcessorSubsidy
    );
  }

  /**
   * @notice Best-effort batch: withdrawals that fail the min-reward gate or the Portal call are
   *         skipped; a context mismatch reverts the whole batch instead — it means the caller
   *         and the Portal disagreed on the operation anchor, which is a structural error rather
   *         than a per-withdrawal failure.
   */
  function processWithdrawalsAllowingSkip(
    address _portal,
    ISubsidyManager _subsidyManager,
    ProcessWithdrawalRequest[] calldata _withdrawals,
    uint256 _minProcessorReward
  ) external returns (ProcessResult[] memory results) {
    ITippedPortal portal = ITippedPortal(_portal);
    IERC20 token = $tokenOf[portal];
    require(address(token) != address(0), PortalNotRegistered());
    require(address(_subsidyManager) != address(0), MissingSubsidyManager());

    results = new ProcessResult[](_withdrawals.length);

    uint256 totalProcessorTip = 0;
    uint256 totalProcessorSubsidy = 0;
    uint256 successCount = 0;

    for (uint256 i = 0; i < _withdrawals.length; i++) {
      ProcessWithdrawalRequest calldata w = _withdrawals[i];

      uint256 subsidy = _subsidyManager.withdrawalSubsidy(_portal, w.subsidyContext, totalProcessorSubsidy);
      uint256 processorReward = w.subsidyContext.tip + subsidy;
      if (processorReward < _minProcessorReward) {
        continue;
      }

      try portal.processWithdrawal(w.processData) returns (ITippedPortal.RewardContext memory portalContext) {
        _assertContextsMatch(portalContext, w.subsidyContext);
        results[i].success = true;
        successCount++;
        totalProcessorTip += portalContext.tip;
        totalProcessorSubsidy += subsidy;
      } catch {
        // skip, leave results[i].success = false
      }
    }

    _settleTo(portal, _subsidyManager, token, msg.sender, totalProcessorTip, totalProcessorSubsidy);
    emit WithdrawalsProcessed(
      _portal, address(_subsidyManager), msg.sender, successCount, totalProcessorTip, totalProcessorSubsidy
    );
  }

  // ─── prover flow ───

  /**
   * @notice Strict batch of prover claims against `_portal`. Rewards (tip + subsidy) ship to
   *         `_prover`, not `msg.sender`, so anyone can submit the transaction on the prover's
   *         behalf but only the prover collects.
   * @param _portal Portal whose escrow holds the prover tips. Must be registered.
   * @param _subsidyManager Caller-selected SubsidyManager to draw subsidy from for this batch.
   * @param _prover Address recorded in the claim ledger and credited with the rewards. Must be
   *        the address whose proof submission the eligibility check looks up.
   * @param _claims Per-claim opaque payload + Outbox membership proof + prover-supplied subsidy
   *        context (operation selector, per-epoch anchor, advertised prover tip).
   * @param _minProverReward Per-claim floor the prover demands on `proverTip + subsidy`.
   */
  function processProverClaims(
    address _portal,
    ISubsidyManager _subsidyManager,
    address _prover,
    ProverClaimLib.ProverClaim[] calldata _claims,
    uint256 _minProverReward
  ) external {
    ITippedPortal portal = ITippedPortal(_portal);
    IERC20 token = $tokenOf[portal];
    require(address(token) != address(0), PortalNotRegistered());
    require(address(_subsidyManager) != address(0), MissingSubsidyManager());

    uint256 totalProverTip = 0;
    uint256 totalProverSubsidy = 0;

    for (uint256 i = 0; i < _claims.length; i++) {
      ProverClaimLib.ProverClaim calldata c = _claims[i];

      uint256 subsidy = _subsidyManager.proverSubsidy(_portal, c.subsidyContext, totalProverSubsidy);
      require(c.subsidyContext.tip + subsidy >= _minProverReward, ProverRewardBelowFloor());

      ITippedPortal.RewardContext memory portalContext =
        ProverClaimLib.verify(_portal, portal, _prover, c, _chainEnv(), $claimed);
      _assertContextsMatch(portalContext, c.subsidyContext);

      // TODO: scale the reward to the prover's slice of the pot at `(epoch, proofLength)` using
      // `(portalContext.tip + subsidy) * proverShare / summedShares`. Blocked on the Rollup
      // exposing per-(epoch, length, prover) share data.
      totalProverTip += portalContext.tip;
      totalProverSubsidy += subsidy;
    }

    _settleTo(portal, _subsidyManager, token, _prover, totalProverTip, totalProverSubsidy);
    emit ProverClaimsProcessed(
      _portal, address(_subsidyManager), _prover, _claims.length, totalProverTip, totalProverSubsidy
    );
  }

  /**
   * @notice Best-effort batch of prover claims. Per-claim failures (min-reward gate, Portal call,
   *         outbox / checkpoint / eligibility / dedup) are caught and the claim is skipped;
   *         successful claims still settle. Same recipient semantics as the strict path.
   */
  function processProverClaimsAllowingSkip(
    ITippedPortal _portal,
    ISubsidyManager _subsidyManager,
    address _prover,
    ProverClaimLib.ProverClaim[] calldata _claims,
    uint256 _minProverReward
  ) external returns (ProcessResult[] memory results) {
    IERC20 token = $tokenOf[_portal];
    require(address(token) != address(0), PortalNotRegistered());
    require(address(_subsidyManager) != address(0), MissingSubsidyManager());

    results = new ProcessResult[](_claims.length);

    uint256 totalProverTip = 0;
    uint256 totalProverSubsidy = 0;
    uint256 successCount = 0;

    for (uint256 i = 0; i < _claims.length; i++) {
      ProverClaimLib.ProverClaim calldata c = _claims[i];

      uint256 subsidy = _subsidyManager.proverSubsidy(address(_portal), c.subsidyContext, totalProverSubsidy);
      if (c.subsidyContext.tip + subsidy < _minProverReward) {
        continue;
      }

      // Self-call so a revert inside `ProverClaimLib.verify` (or the Portal call it makes) rolls
      // back the per-claim state mutation but doesn't kill the batch. A context mismatch on the
      // returned portalContext, on the other hand, is a structural error (caller and Portal
      // disagree on the operation anchor) and is left to propagate out of the success block to
      // revert the whole batch.
      try this.tryProcessProverClaim(
        address(_portal), _prover, c
      ) returns (ITippedPortal.RewardContext memory portalContext) {
        _assertContextsMatch(portalContext, c.subsidyContext);
        results[i].success = true;
        successCount++;
        // TODO: same scaling as the strict path — apply once the Rollup exposes per-(epoch,
        // length, prover) share data.
        totalProverTip += portalContext.tip;
        totalProverSubsidy += subsidy;
      } catch {
        // skip, leave results[i].success = false
      }
    }

    _settleTo(_portal, _subsidyManager, token, _prover, totalProverTip, totalProverSubsidy);
    emit ProverClaimsProcessed(
      address(_portal), address(_subsidyManager), _prover, successCount, totalProverTip, totalProverSubsidy
    );
  }

  /// @notice Self-only entrypoint used by `processProverClaimsAllowingSkip` to wrap per-claim
  ///         verification in try/catch. Guarded against direct external calls because a
  ///         successful run mutates `$claimed` and would otherwise let an attacker brick a
  ///         prover's claims without paying out.
  function tryProcessProverClaim(address _portal, address _prover, ProverClaimLib.ProverClaim calldata _claim)
    external
    onlySelf
    returns (ITippedPortal.RewardContext memory portalContext)
  {
    portalContext = ProverClaimLib.verify(_portal, ITippedPortal(_portal), _prover, _claim, _chainEnv(), $claimed);
  }

  // ─── internals ───

  function _chainEnv() internal view returns (ProverClaimLib.ChainEnv memory) {
    return ProverClaimLib.ChainEnv({rollup: ROLLUP, outbox: OUTBOX, rollupVersion: ROLLUP_VERSION});
  }

  function _settleTo(
    ITippedPortal _portal,
    ISubsidyManager _subsidyManager,
    IERC20 _token,
    address _recipient,
    uint256 _totalTip,
    uint256 _totalSubsidy
  ) internal {
    if (_totalTip > 0) {
      _portal.release(_totalTip, _recipient);
    }
    if (_totalSubsidy > 0) {
      _subsidyManager.release(_token, _totalSubsidy, _recipient);
    }
  }

  function _assertContextsMatch(ITippedPortal.RewardContext memory _a, ITippedPortal.RewardContext calldata _b)
    private
    pure
  {
    require(
      _a.operationSelector == _b.operationSelector && _a.epochNumber == _b.epochNumber
        && _a.checkpointNumber == _b.checkpointNumber && _a.messageLeafIndex == _b.messageLeafIndex && _a.tip == _b.tip,
      ContextMismatch()
    );
  }
}
