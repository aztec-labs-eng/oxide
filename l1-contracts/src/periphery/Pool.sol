// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IDepositSubsidyManager} from "./interfaces/IDepositSubsidyManager.sol";
import {IWithdrawalSubsidyManager} from "./interfaces/IWithdrawalSubsidyManager.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {ICurveStableSwapNg} from "./interfaces/ICurveStableSwapNg.sol";
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";
import {IFirstProverCapture} from "./interfaces/IFirstProverCapture.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {ProverClaimLib} from "./ProverClaimLib.sol";
import {Errors} from "@periphery/Errors.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";

// Tokens of the mainnet swap route (also priced by `DepositSubsidyManager`): USDC swaps to BOLD through the Curve
// BOLD/USDC stableswap-ng pool; USDT hops through the Curve 3pool into USDC first (no BOLD/USDT pool exists).
IERC20 constant BOLD = IERC20(0x6440f144b7e50D6a8439336510312d2F54beB01D);
IERC20 constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
IERC20 constant USDT = IERC20(0xdAC17F958D2ee523a2206206994597C13D831ec7);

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
 *
 *         On Ethereum mainnet `relayedDeposit` also accepts USDC and USDT, swapping them into BOLD through
 *         hardcoded Curve pools before depositing. On every other chain only tokens with a registered Portal
 *         can deposit.
 */
contract Pool is Ownable, IDepositPool, IFirstProverCapture {
  using SafeERC20 for IERC20;

  IRollup public immutable ROLLUP;
  IOutbox public immutable OUTBOX;

  /// @notice Version of the `ROLLUP` from above.
  uint256 public immutable ROLLUP_VERSION;

  /// The following 2 values are here such that we can check a caller is a SIPA contract.
  address public immutable ACCOUNT_REGISTRY;
  address public immutable SIPA_IMPLEMENTATION;

  // ##### SWAP RELATED CONSTANTS #####
  ICurveStableSwapNg public constant BOLD_USDC_POOL = ICurveStableSwapNg(0xEFc6516323FbD28e80B85A497B65A86243a54B3E);
  ICurve3Pool public constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);

  int128 internal constant BOLD_IDX = 0;
  int128 internal constant USDC_IDX = 1;
  int128 internal constant POOL3_USDC_IDX = 1;
  int128 internal constant POOL3_USDT_IDX = 2;

  /// @dev USDC and USDT are 6-decimal, BOLD is 18-decimal.
  uint256 internal constant SIX_TO_EIGHTEEN = 1e12;
  uint256 internal constant BPS = 10_000;
  uint256 internal constant USDC_SLIPPAGE_BPS = 50;
  /// @dev The USDT route crosses two pools; the wider band absorbs the 3pool fee and USDT/USDC drift.
  uint256 internal constant USDT_SLIPPAGE_BPS = 75;

  uint256 internal constant MAINNET_CHAIN_ID = 1;
  // ##################################

  /// @notice At most one Portal per token.
  mapping(IERC20 token => ITippedPortal portal) public $portalFor;
  mapping(ITippedPortal portal => IERC20 token) public $tokenOf;
  /// @notice True once the reward for `(portal, epoch, leafId)` has been collected. Each message pays out exactly
  ///         once, to the prover captured for the earliest checkpoint covering it via `recordFirstProver`.
  mapping(address portal => mapping(uint256 epoch => mapping(uint256 leafId => bool claimed))) public $claimed;

  /// @notice First prover to prove `checkpointNumber`, or `address(0)` if none captured. Only the prover captured
  ///         for the earliest checkpoint covering a message may claim its prover reward.
  mapping(uint256 checkpointNumber => address prover) public $firstProver;

  event PortalRegistered(address indexed portal, address indexed token);
  /// @notice `totalProcessorTip` ships from the Portal's escrow; `totalProcessorSubsidy` from the subsidy manager.
  event WithdrawalsProcessed(
    address indexed portal,
    address indexed subsidyManager,
    address indexed processor,
    uint256 successCount,
    uint256 totalProcessorTip,
    uint256 totalProcessorSubsidy
  );
  /// @notice `totalProverTip` ships from the Portal's escrow; `totalProverSubsidy` from the subsidy manager.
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

  constructor(IRollup _rollup, address _owner, address _accountRegistry) Ownable(_owner) {
    require(_accountRegistry != address(0), Errors.Pool__MissingAccountRegistry());
    ROLLUP = _rollup;
    OUTBOX = _rollup.getOutbox();
    ROLLUP_VERSION = _rollup.getVersion();
    ACCOUNT_REGISTRY = _accountRegistry;
    SIPA_IMPLEMENTATION = AccountRegistry(_accountRegistry).sipaImplementation();

    if (block.chainid == MAINNET_CHAIN_ID) {
      USDC.forceApprove(address(BOLD_USDC_POOL), type(uint256).max);
      USDT.forceApprove(address(THREE_POOL), type(uint256).max);
    }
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
  function relayedDeposit(
    address sentToken,
    address relayer,
    uint256 amount,
    bytes32 recipientCommitment,
    address subsidyManager,
    address depositFeeStore
  ) external override returns (bytes32 key, uint256 index, uint256 forwardedAmount) {
    // Require the caller to be a SIPA contract to prevent farm attack on the DepositSubsidy (see DepositSubsidy.sol
    // for more details).
    _requireSIPACaller();
    require(subsidyManager != address(0), Errors.Pool__MissingSubsidyManager());
    require(depositFeeStore != address(0), Errors.Pool__MissingDepositFeeStore());

    IERC20 depositToken;
    uint256 fee;
    {
      IOxidePortalDeposit portal;
      uint256 depositAmount;
      (portal, depositToken, depositAmount) = _pullDepositAndResolvePortal(IERC20(sentToken), amount);

      fee = IDepositFeeStore(depositFeeStore).depositFee(depositToken);
      require(depositAmount > fee, Errors.Pool__DepositBelowFee(depositAmount, fee));

      forwardedAmount = depositAmount - fee;
      (key, index) = portal.deposit(recipientCommitment, forwardedAmount);
    }

    _rewardRelayer(subsidyManager, IERC20(sentToken), depositToken, fee, relayer);
  }

  /**
   * Rejects any caller other than a registry-deployed SIPA contract.
   */
  function _requireSIPACaller() private view {
    uint256 codeLength = msg.sender.code.length;
    require(codeLength >= 45 && codeLength <= 24_576, Errors.Pool__CallerNotSIPA(msg.sender));
    bytes memory args = Clones.fetchCloneArgs(msg.sender);
    require(
      msg.sender
        == Clones.predictDeterministicAddressWithImmutableArgs(SIPA_IMPLEMENTATION, args, bytes32(0), ACCOUNT_REGISTRY),
      Errors.Pool__CallerNotSIPA(msg.sender)
    );
  }

  /**
   * @notice Pull `_amount` of `_tokenIn` from the caller and resolve the Portal it lands in. A token with its own
   *         Portal is held here for the Portal to pull; on mainnet USDC/USDT without one is swapped into BOLD.
   */
  function _pullDepositAndResolvePortal(IERC20 _tokenIn, uint256 _amount)
    internal
    returns (IOxidePortalDeposit portal, IERC20 depositToken, uint256 depositAmount)
  {
    portal = IOxidePortalDeposit(address($portalFor[_tokenIn]));
    if (address(portal) != address(0)) {
      _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
      return (portal, _tokenIn, _amount);
    }

    // There is no supported portal for the _tokenIn so we check if we are dealing with USDC or USDT on mainnet and
    // if yes we swap to BOLD.
    require(
      block.chainid == MAINNET_CHAIN_ID && (address(_tokenIn) == address(USDC) || address(_tokenIn) == address(USDT)),
      Errors.Pool__NoPortalForToken(address(_tokenIn))
    );
    depositToken = BOLD;
    portal = IOxidePortalDeposit(address($portalFor[BOLD]));
    require(address(portal) != address(0), Errors.Pool__NoPortalForToken(address(BOLD)));
    _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
    depositAmount = _swapToBold(_tokenIn, _amount);
  }

  /**
   * @notice Swap this contract's `_amountIn` of USDC/USDT into BOLD through the pinned Curve pools.
   *
   * @dev    Min-out is anchored to the BOLD/USDC pool's EMA oracle: deposits keep clearing when BOLD trades away from
   *         1:1, while a sandwich can extract at most the band below the EMA price, which in-block manipulation cannot
   *         move.
   *         Note that sandwiching is not much of a concern here as we have low deposit caps and when the deposit caps
   *         are to be removed it is expected that the swap here will be dropped as we will support more than 1
   *         underlying asset.
   */
  function _swapToBold(IERC20 _tokenIn, uint256 _amountIn) internal returns (uint256) {
    if (address(_tokenIn) == address(USDC)) {
      return
        BOLD_USDC_POOL.exchange(USDC_IDX, BOLD_IDX, _amountIn, _minOut(_amountIn, USDC_SLIPPAGE_BPS), address(this));
    }
    // The 3pool returns nothing so the hop's output is read as a balance delta. Reading the whole balance instead
    // would let anyone brick the USDT route by donating USDC: the donation would ride along into every swap and push
    // the deposit over the cap.
    uint256 usdcBefore = USDC.balanceOf(address(this));
    THREE_POOL.exchange(POOL3_USDT_IDX, POOL3_USDC_IDX, _amountIn, 0);
    uint256 usdcOut = USDC.balanceOf(address(this)) - usdcBefore;
    // Anchored to the original USDT amount so the band bounds the whole two-hop route.
    return BOLD_USDC_POOL.exchange(USDC_IDX, BOLD_IDX, usdcOut, _minOut(_amountIn, USDT_SLIPPAGE_BPS), address(this));
  }

  /// @dev Least acceptable BOLD out for `_amountIn` of a 6-decimal dollar stable: the EMA USDC-in-BOLD price minus
  ///      the band.
  function _minOut(uint256 _amountIn, uint256 _slippageBps) internal view returns (uint256) {
    return (_amountIn * SIX_TO_EIGHTEEN * BOLD_USDC_POOL.price_oracle(0) * (BPS - _slippageBps)) / (1e18 * BPS);
  }

  /**
   * @notice Pay the relayer the sender-funded fee plus the manager's subsidy, both in the portal token. The subsidy
   *         is quoted on the sent token so the manager can price the swap gas a route carries.
   */
  function _rewardRelayer(
    address _subsidyManager,
    IERC20 _sentToken,
    IERC20 _depositToken,
    uint256 _fee,
    address _relayer
  ) internal {
    uint256 subsidy = IDepositSubsidyManager(_subsidyManager)
      .depositSubsidy(address($portalFor[_depositToken]), _sentToken, _fee);
    if (_fee > 0) {
      _depositToken.safeTransfer(_relayer, _fee);
    }
    if (subsidy > 0) {
      IDepositSubsidyManager(_subsidyManager).release(_depositToken, subsidy, _relayer);
    }
  }

  // ─── processor flow ───

  /**
   * @notice Strict batch: every withdrawal must clear the per-op reward floor, the Portal call,
   *         and the context-match check. The batch must also clear the batch reward floor. Any
   *         failure reverts the whole batch.
   *         Settlement then ships accumulated processor tips out of the Portal's escrow and
   *         accumulated subsidy out of the subsidy manager, both to `msg.sender`.
   * @param _portal Portal handling these withdrawals. Must be registered.
   * @param _subsidyManager Caller-selected subsidy manager to draw subsidy from for this batch.
   * @param _withdrawals Per-withdrawal opaque payload + processor-supplied subsidy context.
   * @param _floors Per-op and batch reward floors the processor demands.
   */
  function processWithdrawals(
    address _portal,
    IWithdrawalSubsidyManager _subsidyManager,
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
    IWithdrawalSubsidyManager _subsidyManager,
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
   * @notice Batch of prover claims against `_portal`. `msg.sender` must be the prover.
   * @param _portal Portal whose escrow holds the prover tips. Must be registered.
   * @param _subsidyManager Caller-selected subsidy manager to draw subsidy from for this batch.
   * @param _claims Per-claim opaque payload + Outbox membership proof + prover-supplied subsidy
   *        context (operation selector, per-epoch anchor, advertised prover tip).
   * @param _floors Per-claim and batch reward floors the prover demands.
   */
  function processProverClaims(
    ITippedPortal _portal,
    IWithdrawalSubsidyManager _subsidyManager,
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
      totalProverSubsidy += _subsidyManager.batchProverSubsidy(address(_portal), contexts, msg.sender);
    }
    require(totalProverTip + totalProverSubsidy >= _floors.batch, Errors.Pool__BatchProverRewardBelowFloor());

    _settleTo(_portal, _subsidyManager, token, msg.sender, totalProverTip, totalProverSubsidy);
    emit ProverClaimsProcessed(
      address(_portal), address(_subsidyManager), msg.sender, _claims.length, totalProverTip, totalProverSubsidy
    );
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
    IWithdrawalSubsidyManager _subsidyManager,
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
        && _a.messageLeafIndex == _b.messageLeafIndex && _a.pathLength == _b.pathLength && _a.tip == _b.tip
        && keccak256(_a.policyData) == keccak256(_b.policyData),
      Errors.Pool__ContextMismatch()
    );
  }
}
