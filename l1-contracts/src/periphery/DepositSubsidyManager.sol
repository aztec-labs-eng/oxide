// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {ISIPA} from "./interfaces/ISIPA.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {SIPABase} from "./SIPABase.sol";
import {USDC, USDT} from "./Pool.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title DepositSubsidyManager
/// @notice Tops up what a relayer earns for sweeping a deposit into the pool, so relaying stays worthwhile when gas
///         is expensive. Anyone may drive a sweep, and the relayer they name is paid.
/// @dev Two rules keep a sweeper who funds its own deposit from profiting: the payout never exceeds the gas the
///      sweep actually burnt, and `setDepositConfig` refuses an `approximateMinProfit` above `minFee`.
contract DepositSubsidyManager is Ownable, ReentrancyGuardTransient {
  using SafeERC20 for IERC20;

  /// @notice Subsidy parameters, denominated in the portal's underlying token.
  struct Config {
    /// @notice Profit guaranteed to a relayer on top of the gas its sweep burnt. Priority fee is not priced.
    uint128 approximateMinProfit;
    /// @notice Largest subsidy a single sweep may draw. Also bounds what a wrong-but-valid feed answer can cost.
    uint128 max;
    /// @notice Fee below which a sweep draws no subsidy at all.
    uint128 minFee;
  }

  address public immutable PORTAL;
  address public immutable POOL;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;

  SIPAFactory public immutable SIPA_FACTORY;

  AggregatorV3Interface public immutable PRICE_FEED;

  uint256 internal constant MAX_PRICE_AGE = 1 hours;

  uint8 internal constant MAX_FEED_DECIMALS = 77;

  /// @notice Gas refund a sweep earns after the measurement has stopped counting, deducted from what it claims.
  /// @dev The measurement is gross and the relayer pays net: EIP-3529 settles storage refunds at the end of the
  ///      transaction. Capped at a fifth of the figure, mirroring the EVM's own refund cap.
  uint256 public constant REFUND_ALLOWANCE = 60_000;

  /// @notice Most gas a sweep of each kind may be paid for.
  /// @dev A ceiling, not a model. The sweep is metered, so an ordinary sweep is priced on what it burnt and these
  ///      only bound an inflated one. Set at a typical sweep with headroom, measured in `sweepGas.t.sol`.
  uint256 public constant SWEEP_GAS_DEPOSIT_CEILING = 224_000;
  uint256 public constant SWEEP_GAS_DEPOSIT_USDC_CEILING = 362_000;
  uint256 public constant SWEEP_GAS_DEPOSIT_USDT_CEILING = 366_000;

  uint256 public constant SWEEP_GAS_REGISTRATION_CEILING = 529_000;

  Config public $depositConfig;

  event DepositConfigSet(uint128 approximateMinProfit, uint128 max, uint128 minFee);

  constructor(address _owner, address _portal, AggregatorV3Interface _priceFeed, SIPAFactory _sipaFactory)
    Ownable(_owner)
  {
    require(address(_priceFeed).code.length > 0, Errors.DepositSubsidyManager__FeedWithoutCode());

    ITippedPortal portal = ITippedPortal(_portal);
    PORTAL = _portal;
    address pool = portal.POOL();
    POOL = pool;
    SIPA_FACTORY = _sipaFactory;
    IERC20 token = portal.UNDERLYING();
    TOKEN = token;
    TOKEN_DECIMALS = IERC20Metadata(address(token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  /// @notice Sets the subsidy parameters.
  /// @dev Reverts unless `_approximateMinProfit <= _minFee`, which is what stops a self-funded sweep from netting
  ///      the difference. Emits `DepositConfigSet`.
  /// @param _approximateMinProfit Profit guaranteed on top of measured gas.
  /// @param _max Largest subsidy one sweep may draw.
  /// @param _minFee Fee below which no subsidy is paid.
  function setDepositConfig(uint128 _approximateMinProfit, uint128 _max, uint128 _minFee) external onlyOwner {
    require(
      _approximateMinProfit <= _minFee,
      Errors.DepositSubsidyManager__ProfitAboveFeeFloor(_approximateMinProfit, _minFee)
    );

    $depositConfig = Config({approximateMinProfit: _approximateMinProfit, max: _max, minFee: _minFee});
    emit DepositConfigSet(_approximateMinProfit, _max, _minFee);
  }

  /// @notice Sweeps `_sipa` into the pool and pays `_relayer` the subsidy the sweep earns.
  /// @dev Admission and pricing share one lookup: the factory returns the intent only for a clone of a blessed
  ///      implementation, and the sweep is refused unless that clone is bound to this manager's pool. The sweep is
  ///      clocked with `gasleft()` from entry, so the gas spent reaching it is priced too.
  /// @param _sipa The stealth address to sweep.
  /// @param _token Token being swept.
  /// @param _relayer Account paid the fee and the subsidy.
  /// @param _intentData Intent the SIPA commits to, revealed here.
  /// @param _proofs Proofs the intent requires, empty for a plain deposit.
  /// @return subsidy Amount paid to `_relayer`, in the underlying token.
  function sweepForSubsidy(
    ISIPA _sipa,
    address _token,
    address _relayer,
    bytes calldata _intentData,
    bytes calldata _proofs
  ) external nonReentrant returns (uint256 subsidy) {
    uint256 startGas = gasleft();

    SIPABase.Intent intent = SIPA_FACTORY.sipaIntentOf(address(_sipa));
    require(intent != SIPABase.Intent.None, Errors.DepositSubsidyManager__NotASIPA(address(_sipa)));
    require(address(_sipa.depositPool()) == POOL, Errors.DepositSubsidyManager__SIPABoundToAnotherPool(address(_sipa)));

    uint256 fee = _sipa.depositFee();
    _sipa.sweep(_token, _relayer, _intentData, _proofs);
    subsidy = quoteSubsidy(fee, _pricedSweepGas(intent, _token, startGas - gasleft()));

    if (subsidy > 0) {
      TOKEN.safeTransfer(_relayer, subsidy);
    }
  }

  /// @dev Gas the measurement may claim: the refund allowance comes off, then the intent's ceiling caps it.
  function _pricedSweepGas(SIPABase.Intent _intent, address _token, uint256 _measured) internal view returns (uint256) {
    uint256 ceiling = _sweepGasCeilingFor(_intent, _token);
    if (ceiling == 0) {
      return 0;
    }
    return Math.min(_measured - Math.min(REFUND_ALLOWANCE, _measured / 5), ceiling);
  }

  /// @dev Ceiling for an intent and sent token. Zero means the sweep draws no subsidy rather than reverting.
  function _sweepGasCeilingFor(SIPABase.Intent _intent, address _token) internal view returns (uint256) {
    if (_intent == SIPABase.Intent.Registration) {
      return SWEEP_GAS_REGISTRATION_CEILING;
    }
    if (_token == address(TOKEN)) {
      return SWEEP_GAS_DEPOSIT_CEILING;
    }
    if (_token == address(USDC)) {
      return SWEEP_GAS_DEPOSIT_USDC_CEILING;
    }
    if (_token == address(USDT)) {
      return SWEEP_GAS_DEPOSIT_USDT_CEILING;
    }
    return 0;
  }

  /// @notice Subsidy a sweep of `_sweepGas` gas earns, given the `_fee` its depositor paid.
  /// @dev Prices gas at `min(tx.gasprice, block.basefee)` and no priority fee, so a builder including its own
  ///      sweep is never paid more per unit of gas than that sweep cost it. A feed answer that fails its checks
  ///      prices the gas leg at zero rather than reverting the sweep.
  /// @param _fee Fee the depositor funded.
  /// @param _sweepGas Gas the sweep is priced on.
  /// @return Subsidy in the underlying token, bounded by `max` and by the balance held here.
  function quoteSubsidy(uint256 _fee, uint256 _sweepGas) public view returns (uint256) {
    Config memory cfg = $depositConfig;

    if (_sweepGas == 0 || _fee < cfg.minFee) {
      return 0;
    }

    uint256 gasPrice = Math.min(tx.gasprice, block.basefee);

    uint256 depositGasCostUsd = Math.mulDiv(_sweepGas * gasPrice, _tokenWeiPerEth(), 1e18);

    uint256 minRelayerPayout = depositGasCostUsd + cfg.approximateMinProfit;
    if (minRelayerPayout <= _fee) {
      return 0;
    }

    uint256 subsidy = Math.min(minRelayerPayout - _fee, cfg.max);
    return Math.min(subsidy, TOKEN.balanceOf(address(this)));
  }

  /// @dev Token base units per 1 ETH, from the ETH/USD feed with the token treated as USD-pegged. Returns zero on
  ///      a negative, stale, forward-dated or implausibly scaled answer.
  function _tokenWeiPerEth() internal view returns (uint256) {
    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    uint8 feedDecimals = PRICE_FEED.decimals();
    if (
      usdPerEth < 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_PRICE_AGE
        || feedDecimals > MAX_FEED_DECIMALS
    ) {
      return 0;
    }
    return Math.mulDiv(uint256(usdPerEth), 10 ** TOKEN_DECIMALS, 10 ** feedDecimals);
  }

  /// @notice Withdraws the whole subsidy budget to the owner.
  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
