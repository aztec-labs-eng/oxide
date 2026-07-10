// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ISubsidyManager} from "./interfaces/ISubsidyManager.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {IFirstProverCapture} from "./interfaces/IFirstProverCapture.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {ProverClaimLib} from "./ProverClaimLib.sol";
import {Errors} from "@periphery/Errors.sol";

/**
 * @title Pool
 * @notice Atlatl reward Pool. Permissionless entry point for every tipped operation on a
 *         registered Portal: deposit forwarding, processor withdrawal finalisation, and prover
 *         claims.
 *
 *         One Portal per underlying ERC20 — governance registers each Portal before deposits,
 *         processors, or provers can target it, and the Pool refuses double-registration so two
 *         Portals can't claim the same token's escrow rail.
 *
 *         The Pool is tied to a specific Rollup/Outbox version so it can verify Outbox membership
 *         and compute the same per-epoch leaf id the Outbox itself nullifies on.
 */
contract Pool is Ownable, IDepositPool, IFirstProverCapture {
  using SafeERC20 for IERC20;

  IRollup public immutable ROLLUP;
  IOutbox public immutable OUTBOX;

  /// @notice Version of the `ROLLUP` from above.
  uint256 public immutable ROLLUP_VERSION;

  /// @notice At most one Portal per token.
  mapping(IERC20 token => ITippedPortal portal) public $portalFor;
  mapping(ITippedPortal portal => IERC20 token) public $tokenOf;
  /// @notice True once the reward for `(portal, epoch, leafId)` has been collected. Each message pays out exactly
  ///         once — to the prover captured first via `recordFirstProver`, or, absent a capture, to whoever lands a
  ///         valid claim first.
  mapping(address portal => mapping(uint256 epoch => mapping(uint256 leafId => bool claimed))) public $claimed;

  /// @notice First prover to prove `checkpointNumber`, or `address(0)` if none captured. When set, only that prover
  ///         may claim prover rewards for messages this checkpoint made consumable; otherwise first valid claim wins.
  mapping(uint256 checkpointNumber => address prover) public $firstProver;

  event PortalRegistered(address indexed portal, address indexed token);
  /// @notice `totalProcessorTip` ships from the Portal's escrow; `totalProcessorSubsidy` from the SubsidyManager.
  event WithdrawalsProcessed(
    address indexed portal,
    address indexed subsidyManager,
    address indexed processor,
    uint256 successCount,
    uint256 totalProcessorTip,
    uint256 totalProcessorSubsidy
  );
  /// @notice `totalProverTip` ships from the Portal's escrow; `totalProverSubsidy` from the SubsidyManager.
  event ProverClaimsProcessed(
    address indexed portal,
    address indexed subsidyManager,
    address indexed prover,
    uint256 successCount,
    uint256 totalProverTip,
    uint256 totalProverSubsidy
  );
  event FirstProverRecorded(uint256 indexed checkpointNumber, address indexed prover);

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

  struct RewardFloors {
    uint256 perOp;
    uint256 batch;
  }

  struct BatchTotals {
    uint256 tip;
    uint256 subsidy;
    uint256 successCount;
  }

  modifier onlySelf() {
    require(msg.sender == address(this), Errors.Pool__NotSelf());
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
    require(address(token) != address(0), Errors.Pool__InvalidToken());
    require(address($portalFor[token]) == address(0), Errors.Pool__PortalAlreadyRegisteredForToken());
    require(_portal.POOL() == address(this), Errors.Pool__WrongRewardPool());

    $portalFor[token] = _portal;
    $tokenOf[_portal] = token;

    // Portal pulls deposits from the Pool via transferFrom; approve once here instead of per deposit.
    token.forceApprove(address(_portal), type(uint256).max);

    emit PortalRegistered(address(_portal), address(token));
  }

  // ─── deposit flow ───

  /// @inheritdoc IDepositPool
  function rollupVersion() external view override returns (uint256) {
    return ROLLUP_VERSION;
  }

  /// @inheritdoc IDepositPool
  // TODO(GK-746): swap the swept stablecoin into the portal token here before forwarding; this path
  // forwards the swept token directly. Deferred — not needed for the initial release.
  // https://linear.app/aztec-labs/issue/GK-746
  function tippedDeposit(
    address token,
    address relayer,
    uint256 amount,
    bytes32 recipientHash,
    address subsidyManager,
    address depositFeeStore
  ) external override returns (bytes32 key, uint256 index, uint256 forwardedAmount) {
    require(subsidyManager != address(0), Errors.Pool__MissingSubsidyManager());
    require(depositFeeStore != address(0), Errors.Pool__MissingDepositFeeStore());

    IERC20 erc20 = IERC20(token);
    IOxidePortalDeposit portal = IOxidePortalDeposit(address($portalFor[erc20]));
    require(address(portal) != address(0), Errors.Pool__NoPortalForToken(token));

    uint256 fee = IDepositFeeStore(depositFeeStore).depositFee(erc20);
    require(amount > fee, Errors.Pool__DepositBelowFee(amount, fee));

    erc20.safeTransferFrom(msg.sender, address(this), amount);

    forwardedAmount = amount - fee;
    (key, index) = portal.deposit(recipientHash, forwardedAmount);

    // Reward the relayer with the sender-funded fee plus a subsidy
    uint256 subsidy = ISubsidyManager(subsidyManager).depositSubsidy(address(portal), erc20, fee);
    if (fee > 0) {
      erc20.safeTransfer(relayer, fee);
    }
    if (subsidy > 0) {
      ISubsidyManager(subsidyManager).release(erc20, subsidy, relayer);
    }
  }

  // ─── processor flow ───

  /**
   * @notice Strict batch: every withdrawal must clear the per-op reward floor, the Portal call,
   *         and the context-match check. The batch must also clear the batch reward floor. Any
   *         failure reverts the whole batch.
   *         Settlement then ships accumulated processor tips out of the Portal's escrow and
   *         accumulated subsidy out of the SubsidyManager, both to `msg.sender`.
   * @param _portal Portal handling these withdrawals. Must be registered.
   * @param _subsidyManager Caller-selected SubsidyManager to draw subsidy from for this batch.
   * @param _withdrawals Per-withdrawal opaque payload + processor-supplied subsidy context.
   * @param _floors Per-op and batch reward floors the processor demands.
   */
  function processWithdrawals(
    address _portal,
    ISubsidyManager _subsidyManager,
    ProcessWithdrawalRequest[] calldata _withdrawals,
    RewardFloors calldata _floors
  ) external {
    ITippedPortal portal = ITippedPortal(_portal);
    IERC20 token = $tokenOf[portal];
    require(address(token) != address(0), Errors.Pool__PortalNotRegistered());
    require(address(_subsidyManager) != address(0), Errors.Pool__MissingSubsidyManager());

    uint256 totalProcessorTip = 0;
    uint256 totalProcessorSubsidy = 0;
    ITippedPortal.RewardContext[] memory contexts = new ITippedPortal.RewardContext[](_withdrawals.length);

    for (uint256 i = 0; i < _withdrawals.length; i++) {
      ProcessWithdrawalRequest calldata w = _withdrawals[i];

      uint256 subsidy = _subsidyManager.withdrawalSubsidy(_portal, w.subsidyContext, totalProcessorSubsidy);
      require(w.subsidyContext.tip + subsidy >= _floors.perOp, Errors.Pool__ProcessorRewardBelowFloor());

      ITippedPortal.RewardContext memory portalContext = portal.processWithdrawal(w.processData);
      _assertContextsMatch(portalContext, w.subsidyContext);

      totalProcessorTip += portalContext.tip;
      totalProcessorSubsidy += subsidy;
      contexts[i] = portalContext;
    }

    if (_withdrawals.length > 0) {
      totalProcessorSubsidy += _subsidyManager.batchWithdrawalSubsidy(_portal, contexts, false, msg.sender);
    }
    require(totalProcessorTip + totalProcessorSubsidy >= _floors.batch, Errors.Pool__BatchProcessorRewardBelowFloor());

    _settleTo(portal, _subsidyManager, token, msg.sender, totalProcessorTip, totalProcessorSubsidy);
    emit WithdrawalsProcessed(
      _portal, address(_subsidyManager), msg.sender, _withdrawals.length, totalProcessorTip, totalProcessorSubsidy
    );
  }

  /**
   * @notice Best-effort batch: withdrawals that fail the per-op reward floor or the Portal call are
   *         skipped; a context mismatch reverts the whole batch instead — it means the caller
   *         and the Portal disagreed on the operation anchor, which is a structural error rather
   *         than a per-withdrawal failure. The batch reward floor is enforced on the aggregate of the
   *         successful ops; failure reverts the whole batch.
   */
  function processWithdrawalsAllowingSkip(
    address _portal,
    ISubsidyManager _subsidyManager,
    ProcessWithdrawalRequest[] calldata _withdrawals,
    RewardFloors calldata _floors
  ) external returns (ProcessResult[] memory results) {
    IERC20 token = $tokenOf[ITippedPortal(_portal)];
    require(address(token) != address(0), Errors.Pool__PortalNotRegistered());
    require(address(_subsidyManager) != address(0), Errors.Pool__MissingSubsidyManager());

    results = new ProcessResult[](_withdrawals.length);
    BatchTotals memory t;
    ITippedPortal.RewardContext[] memory successContextsWithGaps =
      new ITippedPortal.RewardContext[](_withdrawals.length);

    for (uint256 i = 0; i < _withdrawals.length; i++) {
      ProcessWithdrawalRequest calldata w = _withdrawals[i];

      uint256 subsidy = _subsidyManager.withdrawalSubsidy(_portal, w.subsidyContext, t.subsidy);
      if (w.subsidyContext.tip + subsidy < _floors.perOp) {
        continue;
      }

      try ITippedPortal(_portal)
        .processWithdrawal(w.processData) returns (ITippedPortal.RewardContext memory portalContext) {
        _assertContextsMatch(portalContext, w.subsidyContext);
        results[i].success = true;
        successContextsWithGaps[t.successCount] = portalContext;
        t.successCount++;
        t.tip += portalContext.tip;
        t.subsidy += subsidy;
      } catch {
        // skip, leave results[i].success = false
      }
    }

    if (t.successCount > 0) {
      ITippedPortal.RewardContext[] memory successContexts = _truncate(successContextsWithGaps, t.successCount);
      t.subsidy += _subsidyManager.batchWithdrawalSubsidy(_portal, successContexts, true, msg.sender);
    }
    require(t.tip + t.subsidy >= _floors.batch, Errors.Pool__BatchProcessorRewardBelowFloor());

    _settleTo(ITippedPortal(_portal), _subsidyManager, token, msg.sender, t.tip, t.subsidy);
    emit WithdrawalsProcessed(_portal, address(_subsidyManager), msg.sender, t.successCount, t.tip, t.subsidy);
  }

  // ─── prover flow ───

  /**
   * @notice Strict batch of prover claims against `_portal`. Rewards ship to `msg.sender`, which
   *         must be the prover the per-claim eligibility check accepts (first-prover capture or
   *         recorded proof submission), so only the prover can consume its own claims.
   * @param _portal Portal whose escrow holds the prover tips. Must be registered.
   * @param _subsidyManager Caller-selected SubsidyManager to draw subsidy from for this batch.
   * @param _claims Per-claim opaque payload + Outbox membership proof + prover-supplied subsidy
   *        context (operation selector, per-epoch anchor, advertised prover tip).
   * @param _floors Per-claim and batch reward floors the prover demands.
   */
  function processProverClaims(
    ITippedPortal _portal,
    ISubsidyManager _subsidyManager,
    ProverClaimLib.ProverClaim[] calldata _claims,
    RewardFloors calldata _floors
  ) external {
    IERC20 token = $tokenOf[_portal];
    require(address(token) != address(0), Errors.Pool__PortalNotRegistered());
    require(address(_subsidyManager) != address(0), Errors.Pool__MissingSubsidyManager());

    uint256 totalProverTip = 0;
    uint256 totalProverSubsidy = 0;
    ITippedPortal.RewardContext[] memory contexts = new ITippedPortal.RewardContext[](_claims.length);

    for (uint256 i = 0; i < _claims.length; i++) {
      ProverClaimLib.ProverClaim calldata c = _claims[i];

      uint256 subsidy = _subsidyManager.proverSubsidy(address(_portal), c.subsidyContext, totalProverSubsidy);
      require(c.subsidyContext.tip + subsidy >= _floors.perOp, Errors.Pool__ProverRewardBelowFloor());

      ITippedPortal.RewardContext memory portalContext =
        ProverClaimLib.verify(_portal, msg.sender, c, _chainEnv(), $claimed, $firstProver);
      _assertContextsMatch(portalContext, c.subsidyContext);

      totalProverTip += portalContext.tip;
      totalProverSubsidy += subsidy;
      contexts[i] = portalContext;
    }

    if (_claims.length > 0) {
      totalProverSubsidy += _subsidyManager.batchProverSubsidy(address(_portal), contexts, false, msg.sender);
    }
    require(totalProverTip + totalProverSubsidy >= _floors.batch, Errors.Pool__BatchProverRewardBelowFloor());

    _settleTo(_portal, _subsidyManager, token, msg.sender, totalProverTip, totalProverSubsidy);
    emit ProverClaimsProcessed(
      address(_portal), address(_subsidyManager), msg.sender, _claims.length, totalProverTip, totalProverSubsidy
    );
  }

  /**
   * @notice Best-effort batch of prover claims. Per-claim failures (min-reward gate, Portal call,
   *         outbox / checkpoint / eligibility / dedup) are caught and the claim is skipped;
   *         The batch reward floor is enforced on the aggregate of the successful ops; failure reverts
   *         the whole batch. Same recipient semantics as the strict path: rewards ship to
   *         `msg.sender`, which must be the eligible prover.
   */
  function processProverClaimsAllowingSkip(
    ITippedPortal _portal,
    ISubsidyManager _subsidyManager,
    ProverClaimLib.ProverClaim[] calldata _claims,
    RewardFloors calldata _floors
  ) external returns (ProcessResult[] memory results) {
    IERC20 token = $tokenOf[_portal];
    require(address(token) != address(0), Errors.Pool__PortalNotRegistered());
    require(address(_subsidyManager) != address(0), Errors.Pool__MissingSubsidyManager());

    results = new ProcessResult[](_claims.length);
    BatchTotals memory t;
    ITippedPortal.RewardContext[] memory successContextsWithGaps = new ITippedPortal.RewardContext[](_claims.length);

    for (uint256 i = 0; i < _claims.length; i++) {
      ProverClaimLib.ProverClaim calldata c = _claims[i];

      uint256 subsidy = _subsidyManager.proverSubsidy(address(_portal), c.subsidyContext, t.subsidy);
      if (c.subsidyContext.tip + subsidy < _floors.perOp) {
        continue;
      }

      // Self-call so a revert inside `ProverClaimLib.verify` (or the Portal call it makes) rolls
      // back the per-claim state mutation but doesn't kill the batch. A context mismatch on the
      // returned portalContext, on the other hand, is a structural error (caller and Portal
      // disagree on the operation anchor) and is left to propagate out of the success block to
      // revert the whole batch.
      try this.tryProcessProverClaim(
        _portal, msg.sender, c
      ) returns (ITippedPortal.RewardContext memory portalContext) {
        _assertContextsMatch(portalContext, c.subsidyContext);
        results[i].success = true;
        successContextsWithGaps[t.successCount] = portalContext;
        t.successCount++;
        t.tip += portalContext.tip;
        t.subsidy += subsidy;
      } catch {
        // skip, leave results[i].success = false
      }
    }

    if (t.successCount > 0) {
      ITippedPortal.RewardContext[] memory successContexts = _truncate(successContextsWithGaps, t.successCount);
      t.subsidy += _subsidyManager.batchProverSubsidy(address(_portal), successContexts, true, msg.sender);
    }
    require(t.tip + t.subsidy >= _floors.batch, Errors.Pool__BatchProverRewardBelowFloor());

    _settleTo(_portal, _subsidyManager, token, msg.sender, t.tip, t.subsidy);
    emit ProverClaimsProcessed(address(_portal), address(_subsidyManager), msg.sender, t.successCount, t.tip, t.subsidy);
  }

  /// @notice Self-only entrypoint used by `processProverClaimsAllowingSkip` to wrap per-claim
  ///         verification in try/catch. Guarded against direct external calls because a
  ///         successful run mutates `$claimed` and would otherwise let an attacker brick a
  ///         prover's claims without paying out.
  function tryProcessProverClaim(ITippedPortal _portal, address _prover, ProverClaimLib.ProverClaim calldata _claim)
    external
    onlySelf
    returns (ITippedPortal.RewardContext memory portalContext)
  {
    portalContext = ProverClaimLib.verify(_portal, _prover, _claim, _chainEnv(), $claimed, $firstProver);
  }

  // ─── first-prover capture ───

  /**
   * @notice Stage a first-prover claim for `_checkpointNumber` on behalf of `_prover`. Must be
   *         called in the same transaction as the proof submission, immediately before it.
   * @dev Permissionless: anyone may stage a claim for any prover, since the flag alone confers no
   *      reward. Only the post-proof `recordFirstProver` writes permanent state, and it requires
   *      that the proven checkpoint just advanced to the staged one by the prover's proof.
   */
  function prepareFirstProver(uint256 _checkpointNumber, address _prover) external {
    require(_prover != address(0), Errors.Pool__InvalidProver());
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven < _checkpointNumber, Errors.Pool__CheckpointAlreadyProven(_checkpointNumber, proven));
    bytes32 slot = _computeFirstProverSlot(_checkpointNumber, _prover);
    assembly {
      tstore(slot, 1)
    }
  }

  /**
   * @notice Bind `_prover` as the first-to-prove `_checkpointNumber`. Must be called in the same
   *         transaction as the matching `prepareFirstProver` and after the proof submission.
   *         Permissionless: the transient flag plus the just-advanced proven checkpoint together
   *         attest that the prover drove the proof in.
   * @param _checkpointNumber The captured checkpoint - the proven tip must have just advanced to it.
   * @param _proofLength Length within `_checkpointNumber`'s epoch of the proof that
   *        advanced the tip to it.
   * @param _prover Address being bound as first-to-prove.
   */
  function recordFirstProver(uint256 _checkpointNumber, uint256 _proofLength, address _prover) external {
    bytes32 slot = _computeFirstProverSlot(_checkpointNumber, _prover);
    uint256 prepared;
    assembly {
      prepared := tload(slot)
    }
    require(prepared == 1, Errors.Pool__FirstProverNotPrepared(_checkpointNumber, _prover));
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven == _checkpointNumber, Errors.Pool__CheckpointNotJustProven(_checkpointNumber, proven));
    address existing = $firstProver[_checkpointNumber];
    require(existing == address(0), Errors.Pool__FirstProverAlreadyRecorded(_checkpointNumber, existing));

    // Validate that `_proofLength` is exactly the position of `_checkpointNumber` within its
    // epoch.
    require(
      _proofLength > 0 && _proofLength <= _checkpointNumber,
      Errors.Pool__InvalidProofLengthForCheckpoint(_checkpointNumber, _proofLength)
    );
    uint256 epochNumber = Epoch.unwrap(ROLLUP.getEpochForCheckpoint(_checkpointNumber));
    uint256 firstCheckpointInEpoch = _checkpointNumber - _proofLength + 1;
    ProverClaimLib.assertFirstCheckpointInEpoch(ROLLUP, _checkpointNumber, epochNumber, firstCheckpointInEpoch);

    // The prover must be in the submitter set the rollup recorded for the proofLength in the epoch.
    require(
      ROLLUP.getHasSubmitted(Epoch.wrap(epochNumber), _proofLength, _prover),
      Errors.Pool__ProverDidNotSubmit(_prover, epochNumber, _proofLength)
    );

    $firstProver[_checkpointNumber] = _prover;
    emit FirstProverRecorded(_checkpointNumber, _prover);
  }

  // ─── internals ───

  function _chainEnv() internal view returns (ProverClaimLib.ChainEnv memory) {
    return ProverClaimLib.ChainEnv({rollup: ROLLUP, outbox: OUTBOX, rollupVersion: ROLLUP_VERSION});
  }

  /// @dev Transient-storage slot for the `(checkpointNumber, prover)` prepare flag. Namespacing
  ///      the slot avoids any collision with other transient uses inside this contract.
  function _computeFirstProverSlot(uint256 _checkpointNumber, address _prover) internal pure returns (bytes32) {
    return keccak256(abi.encode("Pool.firstProverSlot", _checkpointNumber, _prover));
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

  /// @dev Shrink `_padded` to `_length` entries in-place by overwriting its length prefix.
  function _truncate(ITippedPortal.RewardContext[] memory _padded, uint256 _length)
    internal
    pure
    returns (ITippedPortal.RewardContext[] memory)
  {
    require(_length <= _padded.length, Errors.Pool__TruncateLengthTooLarge());
    assembly {
      mstore(_padded, _length)
    }
    return _padded;
  }

  function _assertContextsMatch(ITippedPortal.RewardContext memory _a, ITippedPortal.RewardContext calldata _b)
    private
    pure
  {
    require(
      _a.operationSelector == _b.operationSelector && _a.epochNumber == _b.epochNumber
        && _a.checkpointNumber == _b.checkpointNumber && _a.messageLeafIndex == _b.messageLeafIndex
        && _a.pathLength == _b.pathLength && _a.tip == _b.tip && keccak256(_a.policyData) == keccak256(_b.policyData),
      Errors.Pool__ContextMismatch()
    );
  }
}
