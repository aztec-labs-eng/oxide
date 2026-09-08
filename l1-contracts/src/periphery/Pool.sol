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
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";
import {IFirstProverCapture} from "./interfaces/IFirstProverCapture.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {ProverClaimLib} from "./ProverClaimLib.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev Mainnet swap route: USDC and USDT each reach DAI in one hop through the Curve 3pool, which holds all three.
IERC20 constant DAI = IERC20(0x6B175474E89094C44Da98b954EedeAC495271d0F);
IERC20 constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
IERC20 constant USDT = IERC20(0xdAC17F958D2ee523a2206206994597C13D831ec7);

/**
 * @title Pool
 * @notice Atlatl reward Pool. Permissionless entry point for every tipped operation on a registered Portal:
 *         forwarding deposits into the bridge, finalising withdrawals for processors, and paying prover claims.
 *
 *         Governance registers one Portal per underlying ERC20 before anything can target it. On Ethereum mainnet
 *         deposits may also arrive as USDC or USDT, which are swapped into DAI before being bridged; on every other
 *         chain a token needs its own registered Portal.
 * @dev Pinned to one Rollup and its Outbox at construction, so it can verify Outbox membership and compute the same
 *      per-epoch leaf id the Outbox nullifies on.
 */
contract Pool is Ownable, IDepositPool, IFirstProverCapture {
  using SafeERC20 for IERC20;

  /// @notice Rollup this Pool serves.
  IRollup public immutable ROLLUP;

  /// @notice `ROLLUP`'s Outbox, where prover claims are proven against.
  IOutbox public immutable OUTBOX;

  /// @notice Version of the `ROLLUP` from above.
  uint256 public immutable ROLLUP_VERSION;

  /// @notice The registry the periphery reads its replaceable pointers from. The Pool only exposes it, so a SIPA's
  ///         intent can reach the registration controller the registry blesses.
  address public immutable NAME_REGISTRY;

  /// @notice Curve 3pool used for the mainnet USDC/USDT to DAI hop.
  ICurve3Pool public constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);

  /// @dev Curve 3pool coin indices.
  int128 internal constant POOL3_DAI_IDX = 0;
  int128 internal constant POOL3_USDC_IDX = 1;
  int128 internal constant POOL3_USDT_IDX = 2;

  uint256 internal constant BPS_DENOMINATOR = 10_000;

  /// @dev Slippage a deposit swap tolerates before it reverts.
  uint256 internal constant DEPOSIT_SWAP_MAX_SLIPPAGE_BPS = 100;

  /// @dev USDC and USDT have 6 decimals; DAI has 18.
  uint256 internal constant STABLE_TO_DAI_DECIMAL_SCALE = 1e12;

  uint256 internal constant MAINNET_CHAIN_ID = 1;

  /// @notice At most one Portal per token.
  mapping(IERC20 token => ITippedPortal portal) public $portalFor;

  /// @notice The token a registered Portal escrows; the reverse of `$portalFor`.
  mapping(ITippedPortal portal => IERC20 token) public $tokenOf;

  /// @notice True once the reward for `(portal, epoch, leafId)` has been collected. Each message pays out exactly
  ///         once, to the prover captured for the earliest checkpoint covering it.
  mapping(address portal => mapping(uint256 epoch => mapping(uint256 leafId => bool claimed))) public $claimed;

  /// @notice First prover to prove `checkpointNumber`, or `address(0)` if none was captured.
  mapping(uint256 checkpointNumber => address prover) public $firstProver;

  /// @notice Emitted when a first prover is bound to a checkpoint. The only on-chain record of who proved a
  ///         checkpoint first, so off-chain provers index it to find the block their capture landed in.
  /// @param checkpointNumber The captured checkpoint.
  /// @param prover The prover bound to it.
  event FirstProverRecorded(uint256 indexed checkpointNumber, address indexed prover);

  /// @notice One withdrawal in a `processWithdrawals` batch.
  /// @param processData Portal-specific payload describing the withdrawal to finalise.
  /// @param subsidyContext The caller's advertised view of the reward, checked against the Portal's own.
  struct ProcessWithdrawalRequest {
    bytes processData;
    ITippedPortal.RewardContext subsidyContext;
  }

  /// @notice Per-entry outcome.
  /// @param success False when the Portal call reverted and the entry was skipped without aborting the batch.
  struct ProcessResult {
    bool success;
  }

  /// @dev Running totals across a `processWithdrawals` batch. Every field but `startGas` counts only the entries
  ///      that succeeded; `failedAttemptGas` is what the rest burned, and is deducted before the subsidy is quoted.
  struct BatchTotals {
    uint256 tip;
    uint256 subsidy;
    uint256 successCount;
    uint256 totalPathLength;
    uint256 startGas;
    uint256 failedAttemptGas;
  }

  /// @param _rollup Rollup this Pool is pinned to; its Outbox and version are read from it.
  /// @param _owner Governance address allowed to register Portals.
  /// @param _nameRegistry Registry the periphery reads its pointers from. Reverts if zero.
  /// @dev On mainnet, approves the Curve 3pool to spend this contract's USDC and USDT once, rather than per swap.
  constructor(IRollup _rollup, address _owner, address _nameRegistry) Ownable(_owner) {
    require(_nameRegistry != address(0), Errors.Pool__MissingNameRegistry());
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
   * @notice Bind `_portal` to its underlying ERC20 so deposits, processors and provers can target it through this
   *         Pool.
   * @param _portal The Portal to register.
   * @dev Owner-only. Reverts if the Portal points at a different Pool, claims the zero token, or shares a token with
   *      an already-registered Portal. Approves the Portal to pull this Pool's balance of that token once, rather
   *      than per deposit.
   */
  function registerPortal(ITippedPortal _portal) external onlyOwner {
    IERC20 token = _portal.UNDERLYING();
    require(address(token) != address(0), Errors.Pool__InvalidToken());
    require(address($portalFor[token]) == address(0), Errors.Pool__PortalAlreadyRegisteredForToken());
    require(_portal.POOL() == address(this), Errors.Pool__WrongRewardPool());

    $portalFor[token] = _portal;
    $tokenOf[_portal] = token;

    token.forceApprove(address(_portal), type(uint256).max);
  }

  // ─── deposit flow ───

  /// @inheritdoc IDepositPool
  function rollupVersion() external view override returns (uint256) {
    return ROLLUP_VERSION;
  }

  /// @inheritdoc IDepositPool
  /// @param sentToken Token pulled from the caller. On mainnet USDC and USDT are swapped into DAI first.
  /// @param relayer Account paid `fee`.
  /// @param amount Amount pulled from the caller, `fee` included.
  /// @param recipientCommitment L2 recipient credited with the rest.
  /// @param fee The relayer's cut of `amount`.
  function relayedDeposit(address sentToken, address relayer, uint256 amount, bytes32 recipientCommitment, uint256 fee)
    external
    override
    returns (bytes32 key, uint256 index, uint256 creditedAmount)
  {
    IERC20 depositToken;
    {
      IOxidePortalDeposit portal;
      uint256 depositAmount;
      (portal, depositToken, depositAmount) = _pullDepositAndResolvePortal(IERC20(sentToken), amount);

      require(depositAmount > fee, Errors.Pool__DepositBelowFee(depositAmount, fee));

      (key, index, creditedAmount) = portal.deposit(recipientCommitment, depositAmount - fee);
    }

    _rewardRelayer(depositToken, fee, relayer);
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
   * @dev    The 3pool returns nothing, so the output is read as a balance delta. Reading the whole balance instead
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
   * @notice Pay the relayer the sender-funded fee, in the portal token. That is the whole of what a deposit pays; a
   *         sweep earns a subsidy on top through `DepositSubsidyManager.sweepForSubsidy`.
   */
  function _rewardRelayer(IERC20 _depositToken, uint256 _fee, address _relayer) internal {
    if (_fee > 0) {
      _depositToken.safeTransfer(_relayer, _fee);
    }
  }

  // ─── processor flow ───

  /// @notice Finalise a batch of withdrawals on `_portal` and pay the caller their tips plus the batch subsidy.
  /// @param _portal Portal holding the withdrawals.
  /// @param _subsidyManager Manager that quotes and pays the gas subsidy.
  /// @param _withdrawals The withdrawals to finalise.
  /// @return results Per-entry outcome, in the order given.
  /// @return totalSubsidy Subsidy paid for the batch.
  /// @dev An entry whose Portal call reverts is skipped rather than aborting the batch, and the gas it burned is
  ///      excluded from the subsidised total so a griefer cannot bill the subsidy for failures. Results and the
  ///      subsidy are returned rather than only emitted because `eth_call` cannot read events or balance deltas.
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

  /// @notice Collect prover rewards for a batch of proven messages and pay the caller their tips plus the subsidy.
  /// @param _portal Portal the messages were sent to.
  /// @param _subsidyManager Manager that quotes and pays the subsidy.
  /// @param _claims The claims to verify and settle.
  /// @return totalSubsidy Subsidy paid for the batch.
  /// @dev Every claim must verify, so unlike `processWithdrawals` one bad entry reverts the batch. The caller must
  ///      be the prover captured for the earliest checkpoint covering each message, and each message pays out once.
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
   * @inheritdoc IFirstProverCapture
   * @param _checkpointNumber Checkpoint the proof will advance the proven tip to.
   * @param _prover Address to stage.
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
   * @inheritdoc IFirstProverCapture
   * @param _checkpointNumber Checkpoint that has just been proven.
   * @param _proofLength Position of `_checkpointNumber` within its epoch. The rollup must have recorded `_prover` as
   *        a submitter at that length, and it must put the checkpoint at an epoch boundary.
   * @param _prover Address being bound.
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

    require(
      _proofLength > 0 && _proofLength <= _checkpointNumber,
      Errors.Pool__InvalidProofLengthForCheckpoint(_checkpointNumber, _proofLength)
    );
    uint256 epochNumber = Epoch.unwrap(ROLLUP.getEpochForCheckpoint(_checkpointNumber));
    uint256 firstCheckpointInEpoch = _checkpointNumber - _proofLength + 1;
    ProverClaimLib.assertFirstCheckpointInEpoch(ROLLUP, _checkpointNumber, epochNumber, firstCheckpointInEpoch);

    require(
      ROLLUP.getHasSubmitted(Epoch.wrap(epochNumber), _proofLength, _prover),
      Errors.Pool__ProverDidNotSubmit(_prover, epochNumber, _proofLength)
    );

    $firstProver[_checkpointNumber] = _prover;
    emit FirstProverRecorded(_checkpointNumber, _prover);
  }

  // ─── internals ───

  /// @dev The chain wiring `ProverClaimLib` reads on every claim.
  function _chainEnv() internal view returns (ProverClaimLib.ChainEnv memory) {
    return ProverClaimLib.ChainEnv({rollup: ROLLUP, outbox: OUTBOX, rollupVersion: ROLLUP_VERSION});
  }

  /// @dev Transient-storage slot for the `(checkpointNumber, prover)` prepare flag. Namespacing the slot avoids any
  ///      collision with other transient uses inside this contract.
  function _computeFirstProverSlot(uint256 _checkpointNumber, address _prover) internal pure returns (bytes32) {
    return keccak256(abi.encode("Pool.firstProverSlot", _checkpointNumber, _prover));
  }

  /// @dev Pay a batch out: tips come from the Portal's escrow, the subsidy from the subsidy manager.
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

  /// @dev Reverts unless the Portal's own reward context matches the one the caller advertised, so the subsidy is
  ///      quoted against figures the Portal confirmed.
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
