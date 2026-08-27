// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {USDC, USDT} from "./Curve3PoolDepositSwapHelper.sol";
import {DepositRouter} from "./DepositRouter.sol";
import {AccountRegistry} from "./AccountRegistry.sol";
import {SIPABase} from "./SIPABase.sol";
import {IDepositSubsidyManager} from "./interfaces/IDepositSubsidyManager.sol";
import {IResolver} from "./interfaces/IResolver.sol";
import {Errors} from "@periphery/Errors.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

/// @notice Pays bounded deposit subsidies only after a canonical SIPA deposits through its pinned router.
contract DepositSubsidyManager is IDepositSubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  struct Config {
    uint128 approximateMinProfit;
    uint128 max;
    uint128 minFee;
  }

  DepositRouter public immutable DEPOSIT_ROUTER;
  address public immutable ACCOUNT_REGISTRY;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;
  AggregatorV3Interface public immutable PRICE_FEED;

  uint256 internal constant MAX_PRICE_AGE = 1 hours;
  uint256 internal constant SWEEP_GAS_USDC = 395_000;
  uint256 internal constant SWEEP_GAS_USDT = 394_000;

  Config public $depositConfig;

  constructor(address owner, DepositRouter depositRouter, AggregatorV3Interface priceFeed) Ownable(owner) {
    require(address(priceFeed).code.length > 0, Errors.DepositSubsidyManager__FeedWithoutCode());

    DEPOSIT_ROUTER = depositRouter;
    ACCOUNT_REGISTRY = depositRouter.ACCOUNT_REGISTRY();
    IERC20 token = depositRouter.TOKEN();
    TOKEN = token;
    TOKEN_DECIMALS = IERC20Metadata(address(token)).decimals();
    PRICE_FEED = priceFeed;
  }

  /// @notice Set the relayer margin, per-sweep cap, and fee floor.
  function setDepositConfig(uint128 approximateMinProfit, uint128 max, uint128 minFee) external onlyOwner {
    $depositConfig = Config({approximateMinProfit: approximateMinProfit, max: max, minFee: minFee});
  }

  /// @notice Quote the subsidy for a sweep funded with `sentToken`.
  function depositSubsidy(IERC20 sentToken) external view override returns (uint256) {
    return _depositSubsidy(sentToken);
  }

  /// @notice Quote and pay the subsidy for a completed canonical SIPA deposit.
  function claimDepositSubsidy(IERC20 sentToken, address relayer) external override returns (uint256 subsidy) {
    _requireSIPACaller();
    subsidy = _depositSubsidy(sentToken);
    if (subsidy > 0) {
      TOKEN.safeTransfer(relayer, subsidy);
    }
  }

  function _depositSubsidy(IERC20 sentToken) private view returns (uint256) {
    Config memory cfg = $depositConfig;
    uint256 sweepGas = _sweepGasFor(sentToken);
    uint256 fee = DEPOSIT_ROUTER.DEPOSIT_FEE();
    if (sweepGas == 0 || fee < cfg.minFee) {
      return 0;
    }

    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    if (usdPerEth < 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_PRICE_AGE) {
      return 0;
    }
    uint256 depositGasCostUsd =
      (sweepGas * block.basefee * uint256(usdPerEth) * 10 ** TOKEN_DECIMALS) / (1e18 * 10 ** PRICE_FEED.decimals());

    uint256 minRelayerPayout = depositGasCostUsd + cfg.approximateMinProfit;
    if (minRelayerPayout <= fee) {
      return 0;
    }

    uint256 subsidy = Math.min(minRelayerPayout - fee, cfg.max);
    return Math.min(subsidy, TOKEN.balanceOf(address(this)));
  }

  function _sweepGasFor(IERC20 sentToken) private view returns (uint256) {
    if (address(sentToken) == address(TOKEN)) {
      return OxideConstants.CHEAPEST_SIPA_SWEEP_GAS;
    }
    if (address(sentToken) == address(USDC)) {
      return SWEEP_GAS_USDC;
    }
    if (address(sentToken) == address(USDT)) {
      return SWEEP_GAS_USDT;
    }
    return 0;
  }

  function _requireSIPACaller() private view {
    IResolver resolver = IResolver(AccountRegistry(ACCOUNT_REGISTRY).latestResolver());
    if (!resolver.isSIPA(msg.sender) || address(SIPABase(msg.sender).depositRouter()) != address(DEPOSIT_ROUTER)) {
      revert Errors.DepositSubsidyManager__UnauthorizedSIPA(msg.sender);
    }
  }

  /// @notice Return the remaining subsidy budget to the owner.
  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
