// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {ISubsidyManager} from "./interfaces/ISubsidyManager.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

contract SubsidyManager is ISubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  // TODO: clean up the ambiguous naming here Config vs DepositConfig, _computeSubsidy etc.
  struct Config {
    uint256 base;
    uint256 matchBps;
    uint256 max;
  }

  struct DepositConfig {
    /// @notice Target min profit the subsidy manager is guaranteeing to relayers on deposits. Approximate as
    ///         tne calculations don't handle priority fee and we assume the cheapest possible sweep. Denominated in
    ///         the underlying token units. Must be set below deposit fee for the subsidy to not be attackable by
    ///         the relayers.
    uint128 approximateMinProfit;
    /// @notice Maximum subsidy denominated in the underlying token units.
    uint128 max;
  }

  // TODO(benesjan): We trust the pool to behave (it has full power over subsidy balance) so there is not much reason
  // to clutter this contract with PORTAL address check. Drop this immutable var.
  address public immutable PORTAL;
  address public immutable POOL;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;

  /// @notice Chainlink ETH/USD feed.
  AggregatorV3Interface public immutable PRICE_FEED;

  mapping(bytes4 selector => Config config) public $processorConfig;
  mapping(bytes4 selector => Config config) public $proverConfig;
  DepositConfig public $depositConfig;

  constructor(address _owner, address _portal, AggregatorV3Interface _priceFeed) Ownable(_owner) {
    require(address(_priceFeed).code.length > 0, Errors.SubsidyManager__FeedWithoutCode());

    ITippedPortal portal = ITippedPortal(_portal);
    PORTAL = _portal;
    POOL = portal.POOL();
    IERC20 token = portal.UNDERLYING();
    TOKEN = token;
    TOKEN_DECIMALS = IERC20Metadata(address(token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  function setProcessorConfig(bytes4 _selector, uint256 _base, uint256 _matchBps, uint256 _max) external onlyOwner {
    $processorConfig[_selector] = Config({base: _base, matchBps: _matchBps, max: _max});
  }

  function setProverConfig(bytes4 _selector, uint256 _base, uint256 _matchBps, uint256 _max) external onlyOwner {
    $proverConfig[_selector] = Config({base: _base, matchBps: _matchBps, max: _max});
  }

  function setDepositConfig(uint128 _approximateMinProfit, uint128 _max) external onlyOwner {
    $depositConfig = DepositConfig({approximateMinProfit: _approximateMinProfit, max: _max});
  }

  /// @inheritdoc ISubsidyManager
  function depositSubsidy(address _portal, IERC20 _token, uint256 _fee) external view override returns (uint256) {
    require(_portal == PORTAL, Errors.SubsidyManager__WrongPortal());
    require(address(_token) == address(TOKEN), Errors.SubsidyManager__WrongToken());
    DepositConfig memory cfg = $depositConfig;

    // 1. First we compute how much does it cost in USD to sweep the deposit. CHEAPEST_SIPA_SWEEP_GAS prices the
    // cheapest achievable sweep on purpose: it keeps the subsidy at or below a self-sweeping relayer's real cost
    // (deposit fee > subsidy), so a relayer cannot profit by depositing and sweeping his own money; the fee absorbs
    // the shortfall on cold/first-deploy sweeps.
    (, int256 usdPerEth,,,) = PRICE_FEED.latestRoundData();
    uint256 depositGasCostUsd =
      (uint256(OxideConstants.CHEAPEST_SIPA_SWEEP_GAS) * block.basefee * uint256(usdPerEth) * 10 ** TOKEN_DECIMALS)
      / (1e18 * 10 ** PRICE_FEED.decimals());

    // 2. Now we compute the subsidy
    uint256 minRelayerPayout = depositGasCostUsd + cfg.approximateMinProfit;
    if (minRelayerPayout <= _fee) {
      // The fee alone already pays the relayer enough, so there is no shortfall to subsidize.
      return 0;
    }

    uint256 subsidy = Math.min(minRelayerPayout - _fee, cfg.max);
    return Math.min(subsidy, TOKEN.balanceOf(address(this)));
  }

  function withdrawalSubsidy(
    address _portal,
    ITippedPortal.RewardContext calldata _context,
    uint256 _totalProcessorSubsidy
  ) external view override returns (uint256) {
    return _computeSubsidy(_portal, $processorConfig[_context.operationSelector], _context.tip, _totalProcessorSubsidy);
  }

  function proverSubsidy(address _portal, ITippedPortal.RewardContext calldata _context, uint256 _totalProverSubsidy)
    external
    view
    override
    returns (uint256)
  {
    return _computeSubsidy(_portal, $proverConfig[_context.operationSelector], _context.tip, _totalProverSubsidy);
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == POOL, Errors.SubsidyManager__UnauthorizedPool());
    require(address(_token) == address(TOKEN), Errors.SubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
  }

  function _computeSubsidy(address _portal, Config storage _cfg, uint256 _tip, uint256 _totalAlreadyAllocated)
    internal
    view
    returns (uint256)
  {
    require(_portal == PORTAL, Errors.SubsidyManager__WrongPortal());
    uint256 computed = _cfg.base + (_tip * _cfg.matchBps) / 10_000;
    if (computed > _cfg.max) {
      computed = _cfg.max;
    }
    uint256 availableBudget = TOKEN.balanceOf(address(this));
    if (availableBudget >= _totalAlreadyAllocated + computed) {
      return computed;
    }
    return 0;
  }

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
