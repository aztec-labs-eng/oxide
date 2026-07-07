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

contract SubsidyManager is ISubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  // TODO: clean up the ambiguous naming here Config vs DepositConfig, _computeSubsidy etc.
  struct Config {
    uint256 base;
    uint256 matchBps;
    uint256 max;
  }

  /// @notice Deposit-sweep subsidy policy: top the relayer's reward up to the modeled gas cost plus `minProfit`.
  ///         USD amounts are in the token's base units; the token is assumed to be a $1 stablecoin.
  ///         uint128 packs both into one slot.
  struct DepositConfig {
    /// @notice Relayer profit target on top of the modeled gas cost [token units]. Gas is modeled at `block.basefee`
    ///         with no priority fee, so any tip the relayer pays comes out of this margin. That is acceptable:
    ///         near-floor tips cost almost nothing, and when demand spikes EIP-1559 moves the cost into the basefee,
    ///         which the model reads live — sweeps defer only while tips transiently clear inclusion.
    uint128 minProfit;
    /// @notice Subsidy ceiling per sweep [token units]; 0 disables deposit subsidies.
    uint128 max;
  }

  address public immutable PORTAL;
  address public immutable POOL;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;
  /// @notice Gas the model charges for a SIPA deploy+sweep [gas units].
  uint256 public immutable SWEEP_GAS;

  /// @notice Chainlink ETH/USD feed.
  AggregatorV3Interface public immutable PRICE_FEED;

  mapping(bytes4 selector => Config config) public $processorConfig;
  mapping(bytes4 selector => Config config) public $proverConfig;
  DepositConfig public $depositConfig;

  constructor(address _owner, address _portal, uint256 _sweepGas, AggregatorV3Interface _priceFeed) Ownable(_owner) {
    // The feed is queried unguarded on every deposit-subsidy computation, so it must be a contract.
    require(address(_priceFeed).code.length > 0, Errors.SubsidyManager__FeedWithoutCode());
    ITippedPortal portal = ITippedPortal(_portal);
    PORTAL = _portal;
    POOL = portal.POOL();
    IERC20 token = portal.UNDERLYING();
    TOKEN = token;
    TOKEN_DECIMALS = IERC20Metadata(address(token)).decimals();
    SWEEP_GAS = _sweepGas;
    PRICE_FEED = _priceFeed;
  }

  function setProcessorConfig(bytes4 _selector, uint256 _base, uint256 _matchBps, uint256 _max) external onlyOwner {
    $processorConfig[_selector] = Config({base: _base, matchBps: _matchBps, max: _max});
  }

  function setProverConfig(bytes4 _selector, uint256 _base, uint256 _matchBps, uint256 _max) external onlyOwner {
    $proverConfig[_selector] = Config({base: _base, matchBps: _matchBps, max: _max});
  }

  /// @notice Set the deposit subsidy policy. Keep `_minProfit` at or below the deposit fee: a self-sweeper funds the
  ///         fee from its own deposit, so its per-sweep take is `minProfit - fee` — a larger `_minProfit` makes
  ///         farming the budget profitable.
  function setDepositConfig(uint128 _minProfit, uint128 _max) external onlyOwner {
    $depositConfig = DepositConfig({minProfit: _minProfit, max: _max});
  }

  /// @inheritdoc ISubsidyManager
  function depositSubsidy(address _portal, IERC20 _token, uint256 _fee) external view override returns (uint256) {
    require(_portal == PORTAL, Errors.SubsidyManager__WrongPortal());
    require(address(_token) == address(TOKEN), Errors.SubsidyManager__WrongToken());
    DepositConfig memory cfg = $depositConfig;

    // 1. First we compute how much does it cost in USD to sweep the deposit

    // USD cost (token units) of SWEEP_GAS at the current basefee and feed price:
    // [wei] * [USD/ETH, feed decimals] -> token base units; single divide last for precision.
    (, int256 answer,,,) = PRICE_FEED.latestRoundData();
    uint256 depositGasCostUsd = (SWEEP_GAS * block.basefee * uint256(answer) * 10 ** TOKEN_DECIMALS)
      / (1e18 * 10 ** PRICE_FEED.decimals());

    // 2. Now we compute the subsidy
    uint256 minRelayerPayout = depositGasCostUsd + cfg.minProfit;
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
