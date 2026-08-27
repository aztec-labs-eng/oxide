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
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Subsidy manager exists to ensure that deposit relaying stays profitable even in expensive network
/// conditions (within limits).
///
/// @dev Farm-safety is an economic bound, not a caller identity. Anyone can call `relayedDeposit` and be both
///      depositor and relayer, so the quote must make every sweep unprofitable in itself. The Pool passes the gas
///      the deposit measurably consumed; the refund is `min(cost(4/5 x measured + overhead) + approximateMinProfit
///      - fee, max)` priced at basefee. A self-sweeper's net stays non-positive because:
///        1. the credited gas never exceeds what the caller irrevocably paid — the measurement burned inside the
///           caller's own tx, EIP-3529 caps a tx's refunds at a fifth of gross gas (the flow's transient slots
///           refund on clearing), and the allowance stays below four fifths of the per-call burn outside the window;
///        2. `approximateMinProfit <= minFee` — the fee is a wash for a self-sweeper, so the margin must not
///           survive the wash.
///      Inflating the measured window burns gas 1:1 and `max` caps the payout, so the budget drains slower than the
///      attacker spends. Residual: zero-profit budget burn by sweeping genuine deposits at the floor.
///
///      The fee covers the honest caller-side overhead the window cannot credit (intrinsic gas, the SIPA frame,
///      deploy) at typical basefees; above them relayers defer. Pricing is fixed per deployment: changing it is a
///      new manager plus a relayer re-point — nothing on-chain pins the manager address.
contract DepositSubsidyManager is IDepositSubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  struct Config {
    /// @notice Min profit guaranteed to a relayer sweeping in the cheapest regime, in underlying token units.
    ///         Approximate: priority fee is not modeled.
    uint128 approximateMinProfit;
    /// @notice Per-deposit subsidy ceiling in underlying token units; bounds the worst-case budget drain per sweep.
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

  /// @dev Gas credited on top of the discounted measurement for the per-call burn the window cannot see (calldata,
  ///      call dispatch, the reward payout). MUST stay below four fifths of that burn's real floor or a batched
  ///      self-sweeper nets the excess.
  uint256 public constant MEASURED_GAS_OVERHEAD = 25_000;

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
    $depositConfig = Config({approximateMinProfit: _approximateMinProfit, max: _max, minFee: _minFee});
  }

  /// @inheritdoc IDepositSubsidyManager
  function depositSubsidy(address _portal, IERC20, uint256 _fee, uint256 _gasUsed)
    external
    view
    override
    returns (uint256)
  {
    require(_portal == PORTAL, Errors.DepositSubsidyManager__WrongPortal());
    Config memory cfg = $depositConfig;

    // The fee floor avoids farming; farm-safe while minFee >= approximateMinProfit.
    if (_fee < cfg.minFee) {
      return 0;
    }

    // 1. Cost in USD of the gas this deposit is credited with. Four fifths of the measurement: a tx can refund at
    // most a fifth of its gross gas (EIP-3529), so this is a floor on what the caller irrevocably paid for the
    // window; crediting the full measurement would overpay refund-heavy sweeps.
    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    // Bad reading (negative/stale): set subsidy to 0.
    if (usdPerEth < 0 || block.timestamp - updatedAt > MAX_PRICE_AGE) {
      return 0;
    }
    uint256 creditedGas = (_gasUsed * 4) / 5 + MEASURED_GAS_OVERHEAD;
    uint256 depositGasCostUsd =
      (creditedGas * block.basefee * uint256(usdPerEth) * 10 ** TOKEN_DECIMALS) / (1e18 * 10 ** PRICE_FEED.decimals());

    // 2. Now we compute the subsidy
    uint256 minRelayerPayout = depositGasCostUsd + cfg.approximateMinProfit;
    if (minRelayerPayout <= _fee) {
      // The fee alone already pays the relayer enough, so there is no shortfall to subsidize.
      return 0;
    }

    uint256 subsidy = Math.min(minRelayerPayout - _fee, cfg.max);
    return Math.min(subsidy, TOKEN.balanceOf(address(this)));
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == POOL, Errors.DepositSubsidyManager__UnauthorizedPool());
    require(address(_token) == address(TOKEN), Errors.DepositSubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
  }

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
