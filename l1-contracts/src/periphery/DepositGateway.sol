// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IDepositSubsidyManager} from "./interfaces/IDepositSubsidyManager.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {IDepositGateway} from "./interfaces/IDepositGateway.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors} from "@periphery/Errors.sol";

// Tokens of the temporary mainnet swap route. PR6 moves this route behind a fixed adapter.
IERC20 constant DAI = IERC20(0x6B175474E89094C44Da98b954EedeAC495271d0F);
IERC20 constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
IERC20 constant USDT = IERC20(0xdAC17F958D2ee523a2206206994597C13D831ec7);

/// @notice Routes SIPA balances into one Portal.
/// @dev This contract owns deposit fees and optional deposit-subsidy settlement. Pool does not own either flow.
contract DepositGateway is IDepositGateway {
  using SafeERC20 for IERC20;

  address public immutable PORTAL;
  address public immutable ACCOUNT_REGISTRY;
  IERC20 public immutable TOKEN;
  uint256 public immutable ROLLUP_VERSION;

  ICurve3Pool public constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);

  int128 internal constant POOL3_DAI_IDX = 0;
  int128 internal constant POOL3_USDC_IDX = 1;
  int128 internal constant POOL3_USDT_IDX = 2;
  uint256 internal constant MAINNET_CHAIN_ID = 1;

  constructor(IOxidePortal _portal, address _accountRegistry) {
    require(address(_portal) != address(0), Errors.DepositGateway__InvalidPortal());
    require(_accountRegistry != address(0), Errors.DepositGateway__MissingAccountRegistry());

    PORTAL = address(_portal);
    ACCOUNT_REGISTRY = _accountRegistry;
    TOKEN = _portal.UNDERLYING();
    ROLLUP_VERSION = _portal.ROLLUP_VERSION();

    TOKEN.forceApprove(address(_portal), type(uint256).max);
    if (block.chainid == MAINNET_CHAIN_ID) {
      USDC.forceApprove(address(THREE_POOL), type(uint256).max);
      USDT.forceApprove(address(THREE_POOL), type(uint256).max);
    }
  }

  /// @inheritdoc IDepositPool
  function rollupVersion() external view override returns (uint256) {
    return ROLLUP_VERSION;
  }

  /// @inheritdoc IDepositPool
  function relayedDeposit(
    address _sentToken,
    address _relayer,
    uint256 _amount,
    bytes32 _recipientCommitment,
    address _subsidyManager,
    address _depositFeeStore
  ) external override returns (bytes32 key, uint256 index, uint256 creditedAmount) {
    require(_subsidyManager != address(0), Errors.DepositGateway__MissingSubsidyManager());
    require(_depositFeeStore != address(0), Errors.DepositGateway__MissingDepositFeeStore());

    (IERC20 depositToken, uint256 depositAmount) = _pullDeposit(IERC20(_sentToken), _amount);
    uint256 fee = IDepositFeeStore(_depositFeeStore).depositFee(depositToken);
    require(depositAmount > fee, Errors.DepositGateway__DepositBelowFee(depositAmount, fee));

    (key, index, creditedAmount) = IOxidePortalDeposit(PORTAL).deposit(_recipientCommitment, depositAmount - fee);

    _rewardRelayer(_subsidyManager, IERC20(_sentToken), depositToken, fee, _relayer);
  }

  /// @dev Pull the sent asset. The temporary mainnet route swaps USDC or USDT into the Portal token.
  function _pullDeposit(IERC20 _tokenIn, uint256 _amount)
    internal
    returns (IERC20 depositToken, uint256 depositAmount)
  {
    if (_tokenIn == TOKEN) {
      _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
      return (_tokenIn, _amount);
    }

    require(
      block.chainid == MAINNET_CHAIN_ID && TOKEN == DAI
        && (address(_tokenIn) == address(USDC) || address(_tokenIn) == address(USDT)),
      Errors.DepositGateway__UnsupportedToken(address(_tokenIn))
    );

    _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
    return (DAI, _swapToDai(_tokenIn, _amount));
  }

  /// @dev Use a DAI balance delta. A donated DAI balance must not change a user's credited amount.
  function _swapToDai(IERC20 _tokenIn, uint256 _amountIn) internal returns (uint256) {
    int128 idxIn = address(_tokenIn) == address(USDC) ? POOL3_USDC_IDX : POOL3_USDT_IDX;
    uint256 daiBefore = DAI.balanceOf(address(this));
    THREE_POOL.exchange(idxIn, POOL3_DAI_IDX, _amountIn, 0);
    return DAI.balanceOf(address(this)) - daiBefore;
  }

  function _rewardRelayer(
    address _subsidyManager,
    IERC20 _sentToken,
    IERC20 _depositToken,
    uint256 _fee,
    address _relayer
  ) internal {
    uint256 subsidy = IDepositSubsidyManager(_subsidyManager).depositSubsidy(PORTAL, _sentToken, _fee);
    if (_fee > 0) {
      _depositToken.safeTransfer(_relayer, _fee);
    }
    if (subsidy > 0) {
      IDepositSubsidyManager(_subsidyManager).release(_depositToken, subsidy, _relayer);
    }
  }
}
