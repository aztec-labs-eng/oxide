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

/// @notice Subsidy manager exists to ensure that relaying stays profitable even in expensive network conditions
/// (within limits).
///
/// @dev Deposit-subsidy security model — why the gas model prices the CHEAPEST sweep and why `approximateMinProfit`
///      must stay below the deposit fee:
///
///      Anyone can farm the subsidy by being both depositor and relayer: deposit your own funds into your own SIPA
///      and sweep them yourself. The fee is a wash (paid out of the deposit, received back as the relayer), so the
///      farmer nets `subsidy - actual gas` per sweep, repeatable until the budget drains. A farmer engineers the
///      cheapest possible sweep: SIPA already deployed, every balance slot warm, sweeps batched so the intrinsic tx
///      gas amortizes away. When the subsidy pays out it equals `modeled cheapest cost + approximateMinProfit - fee`,
///      so the farmer's net is `approximateMinProfit - fee`. Two conditions keep that non-positive:
///        1. the gas model must not exceed the farmer's real cost — `CHEAPEST_SIPA_SWEEP_GAS` prices the cheapest
///           achievable sweep, since pricing any dearer regime would gift the farmer the difference;
///        2. `approximateMinProfit <= fee` — otherwise every self-sweep nets the difference.
///
///      The tension: honest sweeps are often NOT the cheapest case — the first sweep of a SIPA also deploys it and
///      may run unbatched, costing roughly 1.8x the modeled gas. The subsidy cannot price that regime instead without
///      reopening the farm (the farmer always operates in the cheapest one, and the manager cannot tell the two
///      apart), so the shortfall on expensive sweeps is deliberately left to the fee. The fee is sized to cover a
///      deploy+sweep at typical basefees; when basefee spikes past what the fee covers, expensive sweeps go
///      unprofitable and relayers defer them until fees calm down.
contract SubsidyManager is ISubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  // TODO(benesjan): clean up the ambiguous naming here Config vs DepositConfig, _computeSubsidy etc.
  struct Config {
    uint256 base;
    uint256 matchBps;
    uint256 max;
  }

  struct DepositConfig {
    /// @notice Min profit guaranteed to a relayer sweeping in the cheapest regime, in underlying token units.
    ///         Approximate: priority fee is not modeled.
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

    // 1. Cost in USD of the cheapest achievable sweep (the contract docs explain why the cheapest case is the
    // reference).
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

  // This policy grants subsidy per operation, not per batch; the Pool's batch-level query returns zero.
  function batchWithdrawalSubsidy(address, ITippedPortal.RewardContext[] memory, bool, address)
    external
    pure
    override
    returns (uint256)
  {
    return 0;
  }

  function batchProverSubsidy(address, ITippedPortal.RewardContext[] memory, bool, address)
    external
    pure
    override
    returns (uint256)
  {
    return 0;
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
