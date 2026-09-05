// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IWithdrawalSubsidyManager} from "./interfaces/IWithdrawalSubsidyManager.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";
import {IFirstProverCapture} from "./interfaces/IFirstProverCapture.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {ProverClaimLib} from "./ProverClaimLib.sol";
import {Errors} from "@periphery/Errors.sol";
import {SIPAFactory} from "./SIPAFactory.sol";

// Tokens of the mainnet swap route (also priced by `DepositSubsidyManager`): USDC and USDT each swap to DAI in a
// single hop through the Curve 3pool, which holds all three tokens.
IERC20 constant DAI = IERC20(0x6B175474E89094C44Da98b954EedeAC495271d0F);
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
 *         Portals can't claim the same token's escrow.
 *
 *         The Pool is tied to a specific Rollup/Outbox version so it can verify Outbox membership
 *         and compute the same per-epoch leaf id the Outbox itself nullifies on.
 *
 *         On Ethereum mainnet `relayedDeposit` also accepts USDC and USDT, swapping them into DAI through
 *         the hardcoded Curve 3pool before depositing. On every other chain only tokens with a registered Portal
 *         can deposit.
 */
contract Pool is Ownable, IDepositPool, IFirstProverCapture {
  using SafeERC20 for IERC20;

  IRollup public immutable ROLLUP;
  IOutbox public immutable OUTBOX;

  /// @notice Version of the `ROLLUP` from above.
  uint256 public immutable ROLLUP_VERSION;

  /// @notice The registry the periphery reads its replaceable pointers from. The Pool itself only exposes it, so
  ///         a SIPA's intent can reach the registration controller the registry blesses.
  address public immutable NAME_REGISTRY;

  /// @notice The permanent factory that deploys every SIPA and owns the blessed-implementation set. Admission is
  ///         asked of it directly rather than through the registry's swappable resolution module: a module the
  ///         registry owner can re-aim would otherwise decide, on every sweep, what may move funds — and could
  ///         strand a funded SIPA by no longer blessing it. The factory's set only ever grows.
  SIPAFactory public immutable SIPA_FACTORY;

  // ##### SWAP RELATED CONSTANTS #####
  ICurve3Pool public constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);

  int128 internal constant POOL3_DAI_IDX = 0;
  int128 internal constant POOL3_USDC_IDX = 1;
  int128 internal constant POOL3_USDT_IDX = 2;

  uint256 internal constant BPS_DENOMINATOR = 10_000;
  uint256 internal constant DEPOSIT_SWAP_MAX_SLIPPAGE_BPS = 100;
  /// @dev USDC and USDT have 6 decimals; DAI has 18.
  uint256 internal constant STABLE_TO_DAI_DECIMAL_SCALE = 1e12;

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

  /// @notice The capture is the only on-chain record of who proved a checkpoint first, so off-chain provers index this
  ///         event to find the block their capture landed in.
  event FirstProverRecorded(uint256 indexed checkpointNumber, address indexed prover);

  struct ProcessWithdrawalRequest {
    bytes processData;
    ITippedPortal.RewardContext subsidyContext;
  }

  /// @notice Per-entry outcome. `success == false` means the Portal call reverted and the entry was
  ///         skipped without aborting the batch.
  struct ProcessResult {
    bool success;
  }

  struct BatchTotals {
    uint256 tip;
    uint256 subsidy;
    uint256 successCount;
    uint256 totalPathLength;
    uint256 startGas;
    uint256 failedAttemptGas;
  }

  constructor(IRollup _rollup, address _owner, address _nameRegistry, SIPAFactory _sipaFactory) Ownable(_owner) {
    require(_nameRegistry != address(0), Errors.Pool__MissingNameRegistry());
    require(address(_sipaFactory) != address(0), Errors.Pool__MissingSIPAFactory());
    SIPA_FACTORY = _sipaFactory;
    ROLLUP = _rollup;
    OUTBOX = _rollup.getOutbox();
    ROLLUP_VERSION = _rollup.getVersion();
    NAME_REGISTRY = _nameRegistry;

    if (block.chainid == MAINNET_CHAIN_ID) {
      USDC.forceApprove(address(THREE_POOL), type(uint256).max);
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
    address depositFeeStore
  ) external override returns (bytes32 key, uint256 index, uint256 creditedAmount) {
    // Only a blessed SIPA clone reaches here, which is what makes `depositFeeStore` an implementation's immutable
    // rather than a caller's choice.
    _requireSIPACaller();
    require(depositFeeStore != address(0), Errors.Pool__MissingDepositFeeStore());

    IERC20 depositToken;
    uint256 fee;
    {
      IOxidePortalDeposit portal;
      uint256 depositAmount;
      (portal, depositToken, depositAmount) = _pullDepositAndResolvePortal(IERC20(sentToken), amount);

      fee = IDepositFeeStore(depositFeeStore).depositFee(depositToken);
      require(depositAmount > fee, Errors.Pool__DepositBelowFee(depositAmount, fee));

      (key, index, creditedAmount) = portal.deposit(recipientCommitment, depositAmount - fee);
    }

    _rewardRelayer(depositToken, fee, relayer);
  }

  /**
   * Rejects any caller other than a factory-deployed SIPA clone of a blessed intent implementation. The factory owns
   * that set and it only ever grows, so a new intent is a registration there — no Pool change, and nothing that can
   * take admission away from a SIPA already funded.
   *
   * This is no longer about farming a subsidy: the subsidy left the Pool, and an ungated caller provably extracts
   * nothing here (`Pool.ungatedDeposit.t.sol` walks the cases — the fee is bounded by the deposit that call just
   * made, swap output is read as a balance delta so donations are unreachable, and the deposit cap is already
   * exhaustible through `OxidePortal.deposit`, which has no caller gate at all). What the gate buys now is the
   * `depositFeeStore` argument below: it is an implementation's immutable rather than something the caller chose,
   * which is a structural bound instead of a four-step argument about fee ceilings and swap accounting.
   */
  function _requireSIPACaller() private view {
    require(SIPA_FACTORY.isBlessed(msg.sender), Errors.Pool__CallerNotSIPA(msg.sender));
  }

  /**
   * @notice Pull `_amount` of `_tokenIn` from the caller and resolve the Portal it lands in. A token with its own
   *         Portal is held here for the Portal to pull; on mainnet USDC/USDT without one is swapped into DAI.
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
    // if yes we swap to DAI.
    require(
      block.chainid == MAINNET_CHAIN_ID && (address(_tokenIn) == address(USDC) || address(_tokenIn) == address(USDT)),
      Errors.Pool__NoPortalForToken(address(_tokenIn))
    );
    depositToken = DAI;
    portal = IOxidePortalDeposit(address($portalFor[DAI]));
    require(address(portal) != address(0), Errors.Pool__NoPortalForToken(address(DAI)));
    _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
    depositAmount = _swapToDai(_tokenIn, _amount);
  }

  /**
   * @notice Swap this contract's `_amountIn` of USDC/USDT into DAI.
   *
   * @dev    The 3pool returns nothing so the output is read as a balance delta. Reading the whole balance instead
   *         would let anyone brick the route by donating DAI: the donation would ride along into every swap and push
   *         the deposit over the cap.
   */
  function _swapToDai(IERC20 _tokenIn, uint256 _amountIn) internal returns (uint256) {
    int128 idxIn = address(_tokenIn) == address(USDC) ? POOL3_USDC_IDX : POOL3_USDT_IDX;
    uint256 minDy =
      (_amountIn * STABLE_TO_DAI_DECIMAL_SCALE * (BPS_DENOMINATOR - DEPOSIT_SWAP_MAX_SLIPPAGE_BPS)) / BPS_DENOMINATOR;
    uint256 daiBefore = DAI.balanceOf(address(this));
    THREE_POOL.exchange(idxIn, POOL3_DAI_IDX, _amountIn, minDy);
    return DAI.balanceOf(address(this)) - daiBefore;
  }

  /**
   * @notice Pay the relayer the sender-funded fee, in the portal token. That is the whole of what a deposit pays;
   *         a sweep earns a subsidy on top by going through `DepositSubsidyManager.sweepForSubsidy`, which is the
   *         only thing that can measure what the sweep cost.
   */
  function _rewardRelayer(IERC20 _depositToken, uint256 _fee, address _relayer) internal {
    if (_fee > 0) {
      _depositToken.safeTransfer(_relayer, _fee);
    }
  }

  // ─── processor flow ───

  /// @dev we return results and totalSubsidy as there is no way to get events or balance deltas from `eth_call`.
  function processWithdrawals(
    address _portal,
    IWithdrawalSubsidyManager _subsidyManager,
    ProcessWithdrawalRequest[] calldata _withdrawals
  ) external returns (ProcessResult[] memory results, uint256 totalSubsidy) {
    BatchTotals memory t;
    t.startGas = gasleft();
    require(address(_subsidyManager) != address(0), Errors.Pool__MissingSubsidyManager());

    results = new ProcessResult[](_withdrawals.length);

    for (uint256 i = 0; i < _withdrawals.length; i++) {
      uint256 before = gasleft();
      try ITippedPortal(_portal)
        .processWithdrawal(_withdrawals[i].processData) returns (ITippedPortal.RewardContext memory portalContext) {
        _assertContextsMatch(portalContext, _withdrawals[i].subsidyContext);
        results[i].success = true;
        t.successCount++;
        t.tip += portalContext.tip;
        t.totalPathLength += portalContext.pathLength;
      } catch {
        // We don't subsidize gas of reverted withdrawals to prevent subsidy griefing
        t.failedAttemptGas += before - gasleft();
      }
    }

    if (t.successCount > 0) {
      t.subsidy = _subsidyManager.batchWithdrawalSubsidy(
        _portal, t.successCount, t.totalPathLength, (t.startGas - gasleft()) - t.failedAttemptGas
      );
    }

    _settleTo(ITippedPortal(_portal), _subsidyManager, $tokenOf[ITippedPortal(_portal)], msg.sender, t.tip, t.subsidy);
    return (results, t.subsidy);
  }

  // ─── prover flow ───

  function processProverClaims(
    ITippedPortal _portal,
    IWithdrawalSubsidyManager _subsidyManager,
    ProverClaimLib.ProverClaim[] calldata _claims
  ) external returns (uint256 totalSubsidy) {
    uint256 totalTip;
    IERC20 token = $tokenOf[_portal];
    require(address(token) != address(0), Errors.Pool__PortalNotRegistered());
    require(address(_subsidyManager) != address(0), Errors.Pool__MissingSubsidyManager());

    ProverClaimLib.ChainEnv memory chainEnv = _chainEnv();

    for (uint256 i = 0; i < _claims.length; i++) {
      ProverClaimLib.ProverClaim calldata c = _claims[i];

      ITippedPortal.RewardContext memory portalContext =
        ProverClaimLib.verify(_portal, msg.sender, c, chainEnv, $claimed, $firstProver);
      _assertContextsMatch(portalContext, c.subsidyContext);

      totalTip += portalContext.tip;
    }

    totalSubsidy = _subsidyManager.batchProverSubsidy(_claims.length);

    _settleTo(_portal, _subsidyManager, token, msg.sender, totalTip, totalSubsidy);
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
