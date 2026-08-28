// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {IDepositSubsidyManager} from "./interfaces/IDepositSubsidyManager.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {USDC, USDT} from "./Pool.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

/// @notice Subsidy manager exists to ensure that deposit relaying stays profitable even in expensive network
/// conditions (within limits).
///
/// @dev Deposit-subsidy security model — why the gas model prices the CHEAPEST sweep and why `approximateMinProfit`
///      must stay below the deposit fee:
///
///      Anyone can farm the subsidy by being both depositor and relayer: deposit your own funds into your own SIPA
///      and sweep them yourself. The fee is a wash (paid out of the deposit, received back as the relayer), so the
///      farmer nets `subsidy - actual gas` per sweep, repeatable until the budget drains. A farmer engineers the
///      cheapest possible sweep with an already deployed SIPA. This manager permits one subsidy payment in each
///      transaction. When the subsidy pays out it equals `modeled cheapest cost + approximateMinProfit - fee`,
///      so the farmer's net is `approximateMinProfit - fee`. Two conditions keep that non-positive:
///        1. the gas model must not exceed the farmer's real cost — `_sweepGasFor` prices the cheapest achievable
///           sweep of each input token, since pricing any dearer regime would gift the farmer the difference;
///        2. `approximateMinProfit <= fee` — otherwise every self-sweep nets the difference.
///
///      The tension: honest sweeps are often NOT the cheapest case — the first sweep of a SIPA also deploys it and
///      may run unbatched, costing roughly 1.8x the modeled gas. The subsidy cannot price that regime instead without
///      reopening the farm (the farmer always operates in the cheapest one, and the manager cannot tell the two
///      apart), so the shortfall on expensive sweeps is deliberately left to the fee. The fee is sized to cover a
///      deploy+sweep at typical basefees; when basefee spikes past what the fee covers, expensive sweeps go
///      unprofitable and relayers defer them until fees calm down.
contract DepositSubsidyManager is IDepositSubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  struct Config {
    /// @notice Min profit guaranteed to a relayer sweeping in the cheapest regime, in underlying token units.
    ///         Approximate: priority fee is not modeled.
    uint128 approximateMinProfit;
    /// @notice Maximum subsidy denominated in the underlying token units.
    uint128 max;
    /// @notice Fee floor below which a deposit gets no subsidy.
    uint128 minFee;
  }

  // TODO(benesjan): We trust the pool to behave (it has full power over subsidy balance) so there is not much reason
  // to clutter this contract with PORTAL address check. Drop this immutable var.
  address public immutable PORTAL;
  address public immutable POOL;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;

  /// @notice Chainlink ETH/USD feed.
  AggregatorV3Interface public immutable PRICE_FEED;

  /// @notice Max age of a feed answer before it is rejected as stale. Should be >= the feed's heartbeat.
  uint256 internal constant MAX_PRICE_AGE = 1 hours;

  /// @dev Cheapest deposit gas of the USDC/USDT routes: `CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS` plus the marginal of the
  /// single 3pool hop into DAI, measured in `test/fork/DepositSubsidyManager.sweepGas.fork.t.sol`.
  uint256 internal constant SWEEP_GAS_USDC = 190_000;
  uint256 internal constant SWEEP_GAS_USDT = 189_000;

  /// @dev Prevents a caller from collecting repeated warm-state subsidies in one transaction.
  bytes32 private constant SUBSIDY_PAID_SLOT = keccak256("oxide.DepositSubsidyManager.subsidyPaid");

  Config public $depositConfig;

  constructor(address _owner, address _portal, AggregatorV3Interface _priceFeed) Ownable(_owner) {
    require(address(_priceFeed).code.length > 0, Errors.DepositSubsidyManager__FeedWithoutCode());

    ITippedPortal portal = ITippedPortal(_portal);
    PORTAL = _portal;
    POOL = portal.POOL();
    IERC20 token = portal.UNDERLYING();
    TOKEN = token;
    TOKEN_DECIMALS = IERC20Metadata(address(token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  function setDepositConfig(uint128 _approximateMinProfit, uint128 _max, uint128 _minFee) external onlyOwner {
    require(
      _approximateMinProfit <= _minFee,
      Errors.DepositSubsidyManager__ProfitExceedsMinFee(_approximateMinProfit, _minFee)
    );
    $depositConfig = Config({approximateMinProfit: _approximateMinProfit, max: _max, minFee: _minFee});
  }

  /// @inheritdoc IDepositSubsidyManager
  function depositSubsidy(address _portal, IERC20 _token, uint256 _fee) external view override returns (uint256) {
    require(_portal == PORTAL, Errors.DepositSubsidyManager__WrongPortal());
    if (_subsidyPaidThisTransaction()) {
      return 0;
    }
    Config memory cfg = $depositConfig;
    uint256 sweepGas = _sweepGasFor(_token);

    // A sent token without a gas model draws no subsidy rather than blocking the deposit. The fee floor avoids
    // farming; farm-safe while minFee >= _approximateMinProfit.
    if (sweepGas == 0 || _fee < cfg.minFee) {
      return 0;
    }

    // 1. Cost in USD of the cheapest achievable sweep of `_token` (the contract docs explain why the cheapest case
    // is the reference).
    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    // Bad reading (negative/stale): set subsidy to 0.
    if (usdPerEth < 0 || block.timestamp - updatedAt > MAX_PRICE_AGE) {
      return 0;
    }
    uint256 depositGasCostUsd =
      (sweepGas * block.basefee * uint256(usdPerEth) * 10 ** TOKEN_DECIMALS) / (1e18 * 10 ** PRICE_FEED.decimals());

    // 2. Now we compute the subsidy
    uint256 minRelayerPayout = depositGasCostUsd + cfg.approximateMinProfit;
    if (minRelayerPayout <= _fee) {
      // The fee alone already pays the relayer enough, so there is no shortfall to subsidize.
      return 0;
    }

    uint256 subsidy = Math.min(minRelayerPayout - _fee, cfg.max);
    return Math.min(subsidy, TOKEN.balanceOf(address(this)));
  }

  /// @dev Modeled gas of the cheapest sweep per sent token; zero means the token draws no subsidy. The USDC/USDT
  ///      addresses are from mainnet so on non-prod environments we simply get zero subsidy here.
  function _sweepGasFor(IERC20 _token) internal view returns (uint256) {
    if (address(_token) == address(TOKEN)) {
      return OxideConstants.CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS;
    }
    if (address(_token) == address(USDC)) {
      return SWEEP_GAS_USDC;
    }
    if (address(_token) == address(USDT)) {
      return SWEEP_GAS_USDT;
    }
    return 0;
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == POOL, Errors.DepositSubsidyManager__UnauthorizedPool());
    require(address(_token) == address(TOKEN), Errors.DepositSubsidyManager__WrongToken());
    _setSubsidyPaidThisTransaction();
    _token.safeTransfer(_to, _amount);
  }

  function _subsidyPaidThisTransaction() private view returns (bool paid) {
    bytes32 slot = SUBSIDY_PAID_SLOT;
    assembly {
      paid := tload(slot)
    }
  }

  function _setSubsidyPaidThisTransaction() private {
    bytes32 slot = SUBSIDY_PAID_SLOT;
    assembly {
      tstore(slot, 1)
    }
  }

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
