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
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {ITEEPortalDeposit} from "@core/interfaces/ITEEPortalDeposit.sol";
import {ProverClaimLib} from "./ProverClaimLib.sol";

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
contract Pool is Ownable, IDepositPool {
  using SafeERC20 for IERC20;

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
  /// @notice Per-token deposit fee the Pool deducts from a swept balance — the sender's flat cost of
  ///         depositing, paid in full to the relayer that submits the sweep. Defaults to 0 until
  ///         governance sets it.
  mapping(IERC20 token => uint256 fee) public $depositFee;
  /// @notice True once the reward for `(portal, epoch, leafId)` has been collected. Mutated by
  ///         `ProverClaimLib.verify` on every successful claim. Each message pays out exactly
  ///         once — either to the prover captured as first via `recordFirstProver`, or, if no
  ///         capture was recorded, to whoever lands a valid claim first.
  mapping(address portal => mapping(uint256 epoch => mapping(uint256 leafId => bool claimed))) public $claimed;

  /// @notice The prover recorded as the first one to prove `checkpointNumber`, or `address(0)` if
  ///         no first prover was captured for that checkpoint. When set, only that prover is
  ///         eligible to claim prover rewards for messages made consumable by this checkpoint;
  ///         when unset, the existing first-come-first-served behaviour applies.
  mapping(uint256 checkpointNumber => address prover) public $firstProver;

  /// @notice Emitted when governance registers a Portal/token pair. Always emitted exactly once
  ///         per Portal — re-registration reverts.
  event PortalRegistered(address indexed portal, address indexed token);
  /// @notice Emitted when governance sets the per-token deposit fee.
  event DepositFeeSet(address indexed token, uint256 fee);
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
  /// @notice Emitted when `recordFirstProver` binds `prover` as the first-to-prove `checkpointNumber`.
  event FirstProverRecorded(uint256 indexed checkpointNumber, address indexed prover);

  /// @notice Raised when a Portal claims `address(0)` as its underlying — registration would
  ///         leave the Pool unable to route releases.
  error InvalidToken();
  /// @notice Raised when `address(0)` appears as the prover — at first-prover capture time, or
  ///         as the reward recipient on a prover-claim batch.
  error InvalidProver();
  /// @notice Raised when the underlying token already maps to a different (registered) Portal.
  error PortalAlreadyRegisteredForToken();
  /// @notice Raised when the Portal's `POOL()` doesn't match this contract — the Portal would
  ///         reject any tipped finalisation we submit on its behalf.
  error WrongRewardPool();
  /// @notice Raised when batch processing is called for a Portal that was never registered.
  error PortalNotRegistered();
  /// @notice Raised when a deposit targets a token with no registered Portal to forward into.
  error NoPortalForToken(address token);
  /// @notice Raised when a swept amount can't cover the token's deposit fee.
  error DepositBelowFee(uint256 amount, uint256 fee);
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
  /// @notice Raised by `prepareFirstProver` when the rollup has already proven the target
  ///         checkpoint — the proof window for first-prover capture has passed.
  error CheckpointAlreadyProven(uint256 checkpointNumber, uint256 provenCheckpointNumber);
  /// @notice Raised by `recordFirstProver` when `prepareFirstProver(checkpointNumber, prover)` was
  ///         not called in the same transaction — the transient flag is missing, so the prover
  ///         cannot prove they front-ran the proof submission.
  error FirstProverNotPrepared(uint256 checkpointNumber, address prover);
  /// @notice Raised by `recordFirstProver` when the proven checkpoint did not just advance to the
  ///         target one — either the proof did not land in this transaction, or it advanced past
  ///         the checkpoint (empty epochs absorbing multiple checkpoints at once).
  error CheckpointNotJustProven(uint256 checkpointNumber, uint256 provenCheckpointNumber);
  /// @notice Raised by `recordFirstProver` when a first prover has already been recorded for
  ///         `checkpointNumber`. Only one capture per checkpoint; later attempts lose.
  error FirstProverAlreadyRecorded(uint256 checkpointNumber, address existingFirstProver);
  /// @notice Raised by `recordFirstProver` when the supplied `proofLength` does not place
  ///         `checkpointNumber` at position `proofLength` within its epoch — i.e. the implied
  ///         first checkpoint of the epoch is either inside another epoch or rolls off the start
  ///         of the chain.
  error InvalidProofLengthForCheckpoint(uint256 checkpointNumber, uint256 proofLength);
  /// @notice Raised by `recordFirstProver` when the prover is not in the set of submitters for
  ///         `(epoch, proofLength)` — they cannot have made `checkpointNumber` consumable.
  error ProverDidNotSubmit(address prover, uint256 epochNumber, uint256 proofLength);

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

  // ─── deposit flow ───

  /// @inheritdoc IDepositPool
  function rollupVersion() external view override returns (uint256) {
    return ROLLUP_VERSION;
  }

  /// @notice Set the per-token deposit fee — the sender-funded reward paid to the relayer on a sweep.
  function setDepositFee(IERC20 _token, uint256 _fee) external onlyOwner {
    $depositFee[_token] = _fee;
    emit DepositFeeSet(address(_token), _fee);
  }

  /// @inheritdoc IDepositPool
  // TODO(GK-713): a stablecoin→DAI swap before portalling is pending; this path forwards the
  // swept token directly. https://linear.app/aztec-labs/issue/GK-713
  function tippedDeposit(address token, address relayer, uint256 amount, bytes32 recipientHash, address subsidyManager)
    external
    override
    returns (bytes32 key, uint256 index, uint256 forwardedAmount)
  {
    require(subsidyManager != address(0), MissingSubsidyManager());

    IERC20 erc20 = IERC20(token);
    ITEEPortalDeposit portal = ITEEPortalDeposit(address($portalFor[erc20]));
    require(address(portal) != address(0), NoPortalForToken(token));

    uint256 fee = $depositFee[erc20];
    require(amount >= fee, DepositBelowFee(amount, fee));

    erc20.safeTransferFrom(msg.sender, address(this), amount);

    forwardedAmount = amount - fee;
    erc20.forceApprove(address(portal), forwardedAmount);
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
    ITippedPortal _portal,
    ISubsidyManager _subsidyManager,
    address _prover,
    ProverClaimLib.ProverClaim[] calldata _claims,
    uint256 _minProverReward
  ) external {
    IERC20 token = $tokenOf[_portal];
    require(address(token) != address(0), PortalNotRegistered());
    require(address(_subsidyManager) != address(0), MissingSubsidyManager());
    require(_prover != address(0), InvalidProver());

    uint256 totalProverTip = 0;
    uint256 totalProverSubsidy = 0;

    for (uint256 i = 0; i < _claims.length; i++) {
      ProverClaimLib.ProverClaim calldata c = _claims[i];

      uint256 subsidy = _subsidyManager.proverSubsidy(address(_portal), c.subsidyContext, totalProverSubsidy);
      require(c.subsidyContext.tip + subsidy >= _minProverReward, ProverRewardBelowFloor());

      ITippedPortal.RewardContext memory portalContext =
        ProverClaimLib.verify(_portal, _prover, c, _chainEnv(), $claimed, $firstProver);
      _assertContextsMatch(portalContext, c.subsidyContext);

      totalProverTip += portalContext.tip;
      totalProverSubsidy += subsidy;
    }

    _settleTo(_portal, _subsidyManager, token, _prover, totalProverTip, totalProverSubsidy);
    emit ProverClaimsProcessed(
      address(_portal), address(_subsidyManager), _prover, _claims.length, totalProverTip, totalProverSubsidy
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
    require(_prover != address(0), InvalidProver());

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
      try this.tryProcessProverClaim(_portal, _prover, c) returns (ITippedPortal.RewardContext memory portalContext) {
        _assertContextsMatch(portalContext, c.subsidyContext);
        results[i].success = true;
        successCount++;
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
    require(_prover != address(0), InvalidProver());
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven < _checkpointNumber, CheckpointAlreadyProven(_checkpointNumber, proven));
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
    require(prepared == 1, FirstProverNotPrepared(_checkpointNumber, _prover));
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven == _checkpointNumber, CheckpointNotJustProven(_checkpointNumber, proven));
    address existing = $firstProver[_checkpointNumber];
    require(existing == address(0), FirstProverAlreadyRecorded(_checkpointNumber, existing));

    // Validate that `_proofLength` is exactly the position of `_checkpointNumber` within its
    // epoch.
    require(
      _proofLength > 0 && _proofLength <= _checkpointNumber,
      InvalidProofLengthForCheckpoint(_checkpointNumber, _proofLength)
    );
    uint256 epochNumber = Epoch.unwrap(ROLLUP.getEpochForCheckpoint(_checkpointNumber));
    uint256 firstCheckpointInEpoch = _checkpointNumber - _proofLength + 1;
    ProverClaimLib.assertFirstCheckpointInEpoch(ROLLUP, _checkpointNumber, epochNumber, firstCheckpointInEpoch);

    // The prover must be in the submitter set the rollup recorded for the proofLength in the epoch.
    require(
      ROLLUP.getHasSubmitted(Epoch.wrap(epochNumber), _proofLength, _prover),
      ProverDidNotSubmit(_prover, epochNumber, _proofLength)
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
