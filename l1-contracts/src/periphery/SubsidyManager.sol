// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ISubsidyManager} from "./interfaces/ISubsidyManager.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

contract SubsidyManager is ISubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  struct Config {
    uint256 base;
    uint256 matchBps;
    uint256 max;
  }

  /// @notice Deposit-sweep subsidy policy: top the relayer's reward up to the modeled gas cost plus `minProfit`.
  ///         USD amounts are in the token's 6-decimal base units; the token is assumed to be a $1 stablecoin.
  struct DepositConfig {
    /// @notice Assumed priority fee added to `block.basefee` [wei per gas].
    uint256 priorityFee;
    /// @notice Minimum profit guaranteed by the subsidy manager to the relayer
    uint256 minProfit;
    /// @notice Subsidy ceiling per sweep [token units]; 0 disables deposit subsidies.
    uint256 max;
  }

  /// @notice Feed answers older than this zero the gas leg (Chainlink ETH/USD heartbeats hourly).
  uint256 public constant PRICE_MAX_AGE = 1 days;

  address public immutable PORTAL;
  address public immutable POOL;
  IERC20 public immutable TOKEN;
  /// @notice Gas the model charges for a SIPA deploy+sweep [gas units].
  uint256 public immutable SWEEP_GAS;
  /// @notice Chainlink ETH/USD feed; a stale, invalid, or unset feed zeroes the gas leg of the subsidy.
  AggregatorV3Interface public immutable PRICE_FEED;

  mapping(bytes4 selector => Config config) public $processorConfig;
  mapping(bytes4 selector => Config config) public $proverConfig;
  DepositConfig public $depositConfig;

  constructor(address _owner, address _portal, uint256 _sweepGas, AggregatorV3Interface _priceFeed) Ownable(_owner) {
    ITippedPortal portal = ITippedPortal(_portal);
    PORTAL = _portal;
    POOL = portal.POOL();
    TOKEN = portal.UNDERLYING();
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
  ///         farming the budget profitable. Absurd magnitudes can make `depositSubsidy` revert on overflow, which
  ///         blocks `tippedDeposit` through this manager until reconfigured.
  function setDepositConfig(uint256 _priorityFee, uint256 _minProfit, uint256 _max) external onlyOwner {
    $depositConfig = DepositConfig({priorityFee: _priorityFee, minProfit: _minProfit, max: _max});
  }

  /// @inheritdoc ISubsidyManager
  function depositSubsidy(address _portal, IERC20 _token, uint256 _fee) external view override returns (uint256) {
    require(_portal == PORTAL, Errors.SubsidyManager__WrongPortal());
    require(address(_token) == address(TOKEN), Errors.SubsidyManager__WrongToken());
    uint256 subsidy = _depositSubsidy(_fee);
    return TOKEN.balanceOf(address(this)) >= subsidy ? subsidy : 0;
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

  function _depositSubsidy(uint256 _fee) internal view returns (uint256) {
    DepositConfig memory cfg = $depositConfig;
    uint256 target = _gasCostUsd(cfg.priorityFee) + cfg.minProfit;
    if (target <= _fee) {
      return 0;
    }
    uint256 subsidy = target - _fee;
    return subsidy > cfg.max ? cfg.max : subsidy;
  }

  /// @notice USD cost (token units) of `SWEEP_GAS` at the current basefee and feed price. Returns 0 whenever the feed
  ///         is unset, reverts, or answers something stale or non-positive: a broken feed must degrade the subsidy,
  ///         never block deposits.
  function _gasCostUsd(uint256 _priorityFee) internal view returns (uint256) {
    AggregatorV3Interface feed = PRICE_FEED;
    // Codeless-feed calls revert in the caller (extcodesize check), which try/catch cannot intercept.
    if (address(feed).code.length == 0) {
      return 0;
    }
    try feed.decimals() returns (uint8 feedDecimals) {
      try feed.latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
        if (answer <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > PRICE_MAX_AGE) {
          return 0;
        }
        uint256 gasWei = SWEEP_GAS * (block.basefee + _priorityFee);
        // [wei] * [USD/ETH, feed decimals] -> 6-decimal token units; single divide last for precision.
        return (gasWei * uint256(answer) * 1e6) / (1e18 * 10 ** feedDecimals);
      } catch {
        return 0;
      }
    } catch {
      return 0;
    }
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

  /// @notice Withdraw the full subsidy budget to the owner. `release` is pool-only, so a retired budget is otherwise
  ///         stranded.
  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
