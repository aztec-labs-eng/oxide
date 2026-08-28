// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IDepositSubsidyManager} from "./interfaces/IDepositSubsidyManager.sol";
import {IWithdrawalSubsidyManager} from "./interfaces/IWithdrawalSubsidyManager.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {Errors} from "@periphery/Errors.sol";

// Tokens of the mainnet swap route (also priced by `DepositSubsidyManager`): USDC and USDT each swap to DAI in a
// single hop through the Curve 3pool, which holds all three tokens.
IERC20 constant DAI = IERC20(0x6B175474E89094C44Da98b954EedeAC495271d0F);
IERC20 constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
IERC20 constant USDT = IERC20(0xdAC17F958D2ee523a2206206994597C13D831ec7);

/**
 * @title Pool
 * @notice Permissionless entry point for deposit forwarding, exit rewards, and prover claims.
 *         Each Pool serves one Portal and one immutable underlying token.
 *
 *         The Pool is tied to a specific Rollup/Outbox version so it can verify Outbox membership
 *         and compute the same per-epoch leaf id the Outbox itself nullifies on.
 *
 *         On Ethereum mainnet `relayedDeposit` also accepts USDC and USDT, swapping them into DAI through
 *         the hardcoded Curve 3pool before depositing into a DAI Portal.
 */
contract Pool is Ownable, IDepositPool {
  using SafeERC20 for IERC20;

  IRollup public immutable ROLLUP;
  IOutbox public immutable OUTBOX;

  /// @notice Version of the `ROLLUP` from above.
  uint256 public immutable ROLLUP_VERSION;

  /// @notice Registry exposed for registration SIPAs. Deposit routing does not use it for caller authorization.
  address public immutable ACCOUNT_REGISTRY;

  /// @notice The only underlying token this Pool serves.
  IERC20 public immutable TOKEN;

  // ##### SWAP RELATED CONSTANTS #####
  ICurve3Pool public constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);

  int128 internal constant POOL3_DAI_IDX = 0;
  int128 internal constant POOL3_USDC_IDX = 1;
  int128 internal constant POOL3_USDT_IDX = 2;

  uint256 internal constant MAINNET_CHAIN_ID = 1;
  // ##################################

  /// @notice The only Portal this Pool serves. The owner binds it once after deployment.
  ITippedPortal public $portal;

  struct ProcessWithdrawalRequest {
    bytes processData;
    ITippedPortal.RewardContext subsidyContext;
  }

  constructor(IRollup _rollup, IERC20 _token, address _owner, address _accountRegistry) Ownable(_owner) {
    require(_accountRegistry != address(0), Errors.Pool__MissingAccountRegistry());
    require(address(_token) != address(0), Errors.Pool__InvalidToken());
    ROLLUP = _rollup;
    OUTBOX = _rollup.getOutbox();
    ROLLUP_VERSION = _rollup.getVersion();
    ACCOUNT_REGISTRY = _accountRegistry;
    TOKEN = _token;

    if (block.chainid == MAINNET_CHAIN_ID) {
      USDC.forceApprove(address(THREE_POOL), type(uint256).max);
      USDT.forceApprove(address(THREE_POOL), type(uint256).max);
    }
  }

  // ─── registration ───

  /**
   * @notice Bind the Portal once. The Portal must use this Pool, token, Rollup, Outbox, and version.
   */
  function bindPortal(ITippedPortal _portal) external onlyOwner {
    require(address(_portal) != address(0), Errors.Pool__InvalidPortal());
    require(address($portal) == address(0), Errors.Pool__PortalAlreadyBound());
    require(_portal.POOL() == address(this), Errors.Pool__WrongRewardPool());
    require(_portal.UNDERLYING() == TOKEN, Errors.Pool__WrongToken());
    require(_portal.ROLLUP() == ROLLUP, Errors.Pool__WrongRollup());
    require(_portal.OUTBOX() == OUTBOX, Errors.Pool__WrongOutbox());
    require(_portal.ROLLUP_VERSION() == ROLLUP_VERSION, Errors.Pool__WrongRollupVersion());

    $portal = _portal;

    // Portal pulls deposits from the Pool via transferFrom; approve once here instead of per deposit.
    TOKEN.forceApprove(address(_portal), type(uint256).max);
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
  ) external override returns (bytes32 key, uint256 index, uint256 creditedAmount) {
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

      (key, index, creditedAmount) = portal.deposit(recipientCommitment, depositAmount - fee);
    }

    _rewardRelayer(subsidyManager, IERC20(sentToken), depositToken, fee, relayer);
  }

  /**
   * @notice Pull `_amount` of `_tokenIn` from the caller and resolve the Portal it lands in. A token with its own
   *         Portal is held here for the Portal to pull; on mainnet USDC/USDT without one is swapped into DAI.
   */
  function _pullDepositAndResolvePortal(IERC20 _tokenIn, uint256 _amount)
    internal
    returns (IOxidePortalDeposit portal, IERC20 depositToken, uint256 depositAmount)
  {
    portal = IOxidePortalDeposit(address($portal));
    require(address(portal) != address(0), Errors.Pool__PortalNotRegistered());
    if (_tokenIn == TOKEN) {
      _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
      return (portal, _tokenIn, _amount);
    }

    // There is no supported portal for the _tokenIn so we check if we are dealing with USDC or USDT on mainnet and
    // if yes we swap to DAI.
    require(
      block.chainid == MAINNET_CHAIN_ID && TOKEN == DAI
        && (address(_tokenIn) == address(USDC) || address(_tokenIn) == address(USDT)),
      Errors.Pool__NoPortalForToken(address(_tokenIn))
    );
    depositToken = DAI;
    _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
    depositAmount = _swapToDai(_tokenIn, _amount);
  }

  /**
   * @notice Swap this contract's `_amountIn` of USDC/USDT into DAI through the pinned Curve 3pool.
   *
   * @dev    The swap carries no min-out: sandwiching is not much of a concern here as we have low deposit caps and
   *         when the deposit caps are to be removed it is expected that the swap here will be dropped as we will
   *         support more than 1 underlying asset.
   *         The 3pool returns nothing so the output is read as a balance delta. Reading the whole balance instead
   *         would let anyone brick the route by donating DAI: the donation would ride along into every swap and push
   *         the deposit over the cap.
   */
  function _swapToDai(IERC20 _tokenIn, uint256 _amountIn) internal returns (uint256) {
    int128 idxIn = address(_tokenIn) == address(USDC) ? POOL3_USDC_IDX : POOL3_USDT_IDX;
    uint256 daiBefore = DAI.balanceOf(address(this));
    THREE_POOL.exchange(idxIn, POOL3_DAI_IDX, _amountIn, 0);
    return DAI.balanceOf(address(this)) - daiBefore;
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
    uint256 subsidy = IDepositSubsidyManager(_subsidyManager).depositSubsidy(address($portal), _sentToken, _fee);
    if (_fee > 0) {
      _depositToken.safeTransfer(_relayer, _fee);
    }
    if (subsidy > 0) {
      IDepositSubsidyManager(_subsidyManager).release(_depositToken, subsidy, _relayer);
    }
  }

  // ─── processor flow ───

  /// @notice Relay one withdrawal or refund and settle its processor reward.
  /// @dev The subsidy quote remains batch-shaped until the exit subsidy is replaced. This call always quotes one
  /// successful operation. The return value lets relayers inspect the subsidy through `eth_call`.
  function relayExit(IWithdrawalSubsidyManager _subsidyManager, ProcessWithdrawalRequest calldata _request)
    external
    returns (uint256 subsidy)
  {
    uint256 startGas = gasleft();
    require(address(_subsidyManager) != address(0), Errors.Pool__MissingSubsidyManager());
    ITippedPortal portal = $portal;
    require(address(portal) != address(0), Errors.Pool__PortalNotRegistered());

    ITippedPortal.RewardContext memory portalContext = portal.processWithdrawal(_request.processData);
    _assertContextsMatch(portalContext, _request.subsidyContext);
    subsidy = _subsidyManager.batchWithdrawalSubsidy(address(portal), 1, portalContext.pathLength, startGas - gasleft());

    _settleTo(portal, _subsidyManager, TOKEN, msg.sender, portalContext.tip, subsidy);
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
