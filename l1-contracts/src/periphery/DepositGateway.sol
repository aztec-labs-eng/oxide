// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositSubsidyManager} from "./interfaces/IDepositSubsidyManager.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {AccountRegistry} from "./AccountRegistry.sol";
import {IResolver} from "./interfaces/IResolver.sol";
import {Errors} from "@periphery/Errors.sol";

contract DepositGateway is IDepositPool {
  using SafeERC20 for IERC20;

  IERC20 public constant DAI = IERC20(0x6B175474E89094C44Da98b954EedeAC495271d0F);
  IERC20 public constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
  IERC20 public constant USDT = IERC20(0xdAC17F958D2ee523a2206206994597C13D831ec7);
  ICurve3Pool public constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);
  int128 internal constant POOL3_DAI_IDX = 0;
  int128 internal constant POOL3_USDC_IDX = 1;
  int128 internal constant POOL3_USDT_IDX = 2;
  uint256 internal constant BPS_DENOMINATOR = 10_000;
  /// @dev Floor from stablecoin parity (no oracle). Bounds a 3pool sandwich or depeg; a miss reverts the sweep.
  uint256 internal constant DEPOSIT_SWAP_MAX_SLIPPAGE_BPS = 100;
  /// @dev USDC and USDT have 6 decimals; DAI has 18.
  uint256 internal constant STABLE_TO_DAI_DECIMAL_SCALE = 1e12;
  uint256 internal constant MAINNET_CHAIN_ID = 1;

  address public immutable ACCOUNT_REGISTRY;
  IOxidePortalDeposit public immutable PORTAL;
  IERC20 public immutable UNDERLYING;
  uint256 public immutable ROLLUP_VERSION;

  constructor(IOxidePortal _portal, address _accountRegistry) {
    require(_accountRegistry != address(0), Errors.DepositGateway__MissingAccountRegistry());
    PORTAL = IOxidePortalDeposit(address(_portal));
    UNDERLYING = _portal.UNDERLYING();
    ROLLUP_VERSION = _portal.ROLLUP_VERSION();
    ACCOUNT_REGISTRY = _accountRegistry;
    UNDERLYING.forceApprove(address(_portal), type(uint256).max);
    if (block.chainid == MAINNET_CHAIN_ID && UNDERLYING == DAI) {
      USDC.forceApprove(address(THREE_POOL), type(uint256).max);
      USDT.forceApprove(address(THREE_POOL), type(uint256).max);
    }
  }

  function rollupVersion() external view returns (uint256) {
    return ROLLUP_VERSION;
  }

  function relayedDeposit(
    address _sentToken,
    address _relayer,
    uint256 _amount,
    bytes32 _recipientCommitment,
    address _subsidyManager,
    address _depositFeeStore
  ) external returns (bytes32 key, uint256 index, uint256 creditedAmount) {
    _requireSIPACaller();
    require(_subsidyManager != address(0), Errors.DepositGateway__MissingSubsidyManager());
    require(_depositFeeStore != address(0), Errors.DepositGateway__MissingDepositFeeStore());
    IERC20 sentToken = IERC20(_sentToken);
    uint256 depositAmount;
    if (sentToken == UNDERLYING) {
      sentToken.safeTransferFrom(msg.sender, address(this), _amount);
      depositAmount = _amount;
    } else {
      require(
        block.chainid == MAINNET_CHAIN_ID && UNDERLYING == DAI && (sentToken == USDC || sentToken == USDT),
        Errors.DepositGateway__NoPortalForToken(_sentToken)
      );
      sentToken.safeTransferFrom(msg.sender, address(this), _amount);
      depositAmount = _swapToDai(sentToken, _amount);
    }
    uint256 fee = IDepositFeeStore(_depositFeeStore).depositFee(UNDERLYING);
    require(depositAmount > fee, Errors.DepositGateway__DepositBelowFee(depositAmount, fee));
    (key, index, creditedAmount) = PORTAL.deposit(_recipientCommitment, depositAmount - fee);
    uint256 subsidy = IDepositSubsidyManager(_subsidyManager).depositSubsidy(address(PORTAL), sentToken, fee);
    if (fee > 0) {
      UNDERLYING.safeTransfer(_relayer, fee);
    }
    if (subsidy > 0) {
      IDepositSubsidyManager(_subsidyManager).release(UNDERLYING, subsidy, _relayer);
    }
  }

  function _requireSIPACaller() private view {
    IResolver resolver = IResolver(AccountRegistry(ACCOUNT_REGISTRY).latestResolver());
    require(resolver.isSIPA(msg.sender), Errors.DepositGateway__CallerNotSIPA(msg.sender));
  }

  function _swapToDai(IERC20 _tokenIn, uint256 _amountIn) private returns (uint256) {
    int128 idxIn = _tokenIn == USDC ? POOL3_USDC_IDX : POOL3_USDT_IDX;
    uint256 minDy =
      (_amountIn * STABLE_TO_DAI_DECIMAL_SCALE * (BPS_DENOMINATOR - DEPOSIT_SWAP_MAX_SLIPPAGE_BPS)) / BPS_DENOMINATOR;
    uint256 daiBefore = DAI.balanceOf(address(this));
    THREE_POOL.exchange(idxIn, POOL3_DAI_IDX, _amountIn, minDy);
    return DAI.balanceOf(address(this)) - daiBefore;
  }
}
