// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {ISIPA} from "./interfaces/ISIPA.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Subsidy manager exists to ensure that deposit relaying stays profitable even in expensive network
/// conditions (within limits). A relayer earns the subsidy by sweeping through `sweepForSubsidy`, which is the
/// only thing that measures what a sweep costs; sweeping a SIPA directly still bridges the deposit and still pays
/// the sender-funded fee, it just earns nothing on top.
///
/// @dev Deposit-subsidy security model — why the quote is priced on measured gas, why the window may hold no
///      attacker code, and why `approximateMinProfit` must stay below the deposit fee:
///
///      Anyone can farm the subsidy by being both depositor and relayer: deposit your own funds into your own SIPA
///      and sweep them yourself. The fee is a wash (paid out of the deposit, received back as the relayer), so the
///      farmer nets `subsidy - actual gas` per sweep, repeatable until the budget drains. The subsidy pays
///      `modeled cost + approximateMinProfit - fee`, so three conditions keep the farmer's net non-positive:
///        1. every unit of gas inside the window must be a unit the farmer really paid for;
///        2. the modeled gas must not exceed the gas the sweep really burnt;
///        3. `approximateMinProfit <= fee` — otherwise every self-sweep nets the difference, which is why
///           `setDepositConfig` refuses a config that breaks it.
///
///      Condition 1 is what the SIPA's shape buys. `SIPAFactory.deploySIPA` is permissionless, so the window may
///      hold no code the deployer chose. The fee store is the one that mattered: the Pool `STATICCALL`s it from
///      inside the window with 63/64 of the gas on hand, and while it was a per-SIPA argument an attacker could
///      point it at a loop. The Pool now reads its own immutable, and `SIPAFactory.bless` refuses an implementation
///      whose copy disagrees with that Pool's, so the fee this quote prices is the fee the deposit pays and nothing
///      inside the window answers to the caller.
///
///      Condition 2 rests on the measurement, the ceiling, and the refund allowance below. The figure is not a
///      claim: this contract drives the sweep itself and clocks it with `gasleft()` deltas over code that has
///      already run. Because the window encloses the whole sweep rather than sitting inside it, an intent that
///      costs more than a plain bridge — a registration writes two registries and deploys a 4337 account, all of it
///      before the Pool is reached — prices itself, and so does the 3pool hop a USDC or USDT deposit takes on its
///      way into DAI. `MAX_PRICED_SWEEP_GAS` bounds what any of that can quote.
///
///      Padding is loss-making on top of that: the quote pays for gas at `gasPrice - startPriceWei` while the
///      relayer pays at least `gasPrice`, so every unit burnt to inflate the measurement earns less than it costs.
///      The margin is `startPriceWei` per gas against the strongest adversary — a block builder including its own
///      sweep, whose marginal cost is the basefee alone — and `startPriceWei` plus the tip against everyone else.
///      That is why the quote prices no priority fee at all: reimbursing a tip the builder pays to itself turns
///      padding from loss-making into profitable, at any floor smaller than the reimbursed tip.
///
///      The measurement is gross, and the relayer pays net: a sweep sets and clears storage inside one transaction,
///      which EIP-3529 pays part of back at the end of it, long after `gasleft()` has stopped looking. So the model
///      hands that refund back too — see `REFUND_ALLOWANCE`. The intrinsic 21,000 and the calldata run the other way
///      and are deliberately not added: a farmer batches sweeps through Multicall3 until they amortize to nothing,
///      and a model that charged for them anyway would pay the farmer the difference.
contract DepositSubsidyManager is Ownable, ReentrancyGuardTransient {
  using SafeERC20 for IERC20;

  struct Config {
    /// @notice Min profit guaranteed to a relayer on top of the gas the sweep burnt, in underlying token units.
    ///         Approximate: priority fee is not modeled.
    uint128 approximateMinProfit;
    /// @notice Maximum subsidy denominated in the underlying token units. Covers the dearest sweep at a workaday
    ///         basefee and doubles as the bound on a bad-but-valid price-feed answer, which is why it is not
    ///         simply set out of reach; a sweep dearer than this defers until gas calms down.
    uint128 max;
    /// @notice Fee floor below which a deposit gets no subsidy.
    uint128 minFee;
    /// @notice Gas price at which the subsidy starts, and the per-gas margin the quote keeps below what the sweep
    ///         cost. It is the whole margin against a relayer that gets its own priority fee back, so it must be
    ///         non-zero; `setDepositConfig` enforces that.
    uint128 startPriceWei;
  }

  /// @notice The portal this manager serves. Read by the relayer to check it is quoting the right manager; the
  ///         quote itself no longer takes a portal to compare against.
  address public immutable PORTAL;
  address public immutable POOL;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;

  /// @notice The permanent factory that deploys every SIPA and owns the blessed-implementation set. Admission is
  ///         asked of it directly, never through a pointer someone can re-aim between sweeps.
  SIPAFactory public immutable SIPA_FACTORY;

  /// @notice Chainlink ETH/USD feed.
  AggregatorV3Interface public immutable PRICE_FEED;

  /// @notice Max age of a feed answer before it is rejected as stale. Should be >= the feed's heartbeat.
  uint256 internal constant MAX_PRICE_AGE = 1 hours;

  /// @notice Ceiling on the gas a single sweep can quote, whatever it measured.
  ///
  /// @dev    Sized at roughly double the dearest intent the deposit path runs — a registration, measured on chain at
  ///         758,812 gas — so no honest sweep meets it. It is defence in depth behind the fixed fee store: should
  ///         any future path put caller-influenced work back inside the window, this bounds what that work can quote
  ///         instead of leaving the ceiling at the block gas limit.
  uint256 public constant MAX_PRICED_SWEEP_GAS = 1_500_000;

  /// @notice The EIP-3529 refund a sweep earns, which the measurement counts as spent and the relayer never pays.
  ///
  /// @dev    A sweep sets storage from zero and clears it again inside one transaction — the SIPA's allowance to the
  ///         Pool, and the Pool's holding of the deposit on its way through — each worth 19,900. It also clears the
  ///         SIPA's own balance, which a relayer meets already funded from an earlier block and so reclaims 4,800 on,
  ///         for 44,600 in all. The constant rounds that up. The `/5` mirrors the EVM's own cap of a fifth of the gas
  ///         used, so a small sweep is discounted by what it can actually reclaim rather than by the whole allowance.
  ///         Erring high is the safe direction here: it under-subsidizes, where erring low pays a farmer the
  ///         difference.
  uint256 public constant REFUND_ALLOWANCE = 60_000;

  Config public $depositConfig;

  event DepositConfigSet(uint128 approximateMinProfit, uint128 max, uint128 minFee, uint128 startPriceWei);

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

  /// @notice Set the deposit pricing. Both requires are the farm-safety invariants the model rests on, so they are
  ///         enforced here rather than left to the deploy: a profit target above the fee floor is collectable on
  ///         every self-sweep, and a zero start price hands a relayer that recovers its own priority fee a free
  ///         measurement to pad.
  function setDepositConfig(uint128 _approximateMinProfit, uint128 _max, uint128 _minFee, uint128 _startPriceWei)
    external
    onlyOwner
  {
    require(
      _approximateMinProfit <= _minFee,
      Errors.DepositSubsidyManager__ProfitAboveFeeFloor(_approximateMinProfit, _minFee)
    );
    require(_startPriceWei > 0, Errors.DepositSubsidyManager__ZeroStartPrice());

    $depositConfig =
      Config({approximateMinProfit: _approximateMinProfit, max: _max, minFee: _minFee, startPriceWei: _startPriceWei});
    emit DepositConfigSet(_approximateMinProfit, _max, _minFee, _startPriceWei);
  }

  /**
   * @notice Sweep `_sipa` and pay `_relayer` the subsidy the sweep earns. Permissionless: anyone may drive a sweep,
   *         and the relayer they name is paid.
   *
   * @dev    The window encloses the whole sweep, which is the only place it can: an intent's own work runs in
   *         `SIPABase._execute`, before the deposit pool is reached, so a registration and a plain bridge look
   *         identical from anywhere further in. Everything before the window is this contract's own gate and is
   *         deliberately left out of the quote.
   *
   *         Both requires are load-bearing. Without the first, any contract could be handed gas to burn; without
   *         the second, a clone bound to another rollup version would sweep into that version's pool and bill this
   *         budget. Neither proves anything about what the SIPA reports — the first is a re-derivation of the
   *         caller's own address, the second an equality against this manager's own immutable.
   *
   *         `nonReentrant` covers the one case the pricing cannot survive: a sweep nested inside a sweep would be
   *         paid for on its own window and again as part of the enclosing one.
   */
  function sweepForSubsidy(
    ISIPA _sipa,
    address _token,
    address _relayer,
    bytes calldata _intentData,
    bytes calldata _proofs
  ) external nonReentrant returns (uint256 subsidy) {
    require(SIPA_FACTORY.isBlessed(address(_sipa)), Errors.DepositSubsidyManager__NotASIPA(address(_sipa)));
    require(address(_sipa.depositPool()) == POOL, Errors.DepositSubsidyManager__SIPABoundToAnotherPool(address(_sipa)));

    // The implementation's fee store, which `bless` has already checked against the Pool's, so this is the figure
    // the Pool charges inside the sweep rather than a second opinion about it.
    uint256 fee = IDepositFeeStore(_sipa.depositFeeStore()).depositFee(TOKEN);

    // A SIPA that has no code yet is deployed by a sibling call in the relayer's batch, not from in here, so the
    // clone deployment falls outside this window and a first sweep is paid less than it cost. That is deliberate:
    // under-paying is the safe direction, and topping it up with a constant is what a farmer would collect on
    // every warm re-sweep, where no deployment happens at all.
    uint256 startGas = gasleft();
    _sipa.sweep(_token, _relayer, _intentData, _proofs);
    subsidy = quoteSubsidy(fee, startGas - gasleft());

    if (subsidy > 0) {
      TOKEN.safeTransfer(_relayer, subsidy);
    }
  }

  /// @notice The subsidy a sweep earns, given the `_fee` it paid and the `_measuredGasUsed` it burnt.
  ///         `sweepForSubsidy` is what supplies a real measurement; an off-chain caller can quote its own figure,
  ///         which is why the ceiling and the price floor live here rather than at the measurement.
  ///
  ///         This manager serves one portal, pinned at construction, so it takes no portal argument. Its withdrawal
  ///         sibling does, and needs it: `Pool.processWithdrawals` takes the portal and the manager from its caller.
  function quoteSubsidy(uint256 _fee, uint256 _measuredGasUsed) public view returns (uint256) {
    Config memory cfg = $depositConfig;

    // The fee floor avoids farming; farm-safe while minFee >= _approximateMinProfit.
    if (_fee < cfg.minFee) {
      return 0;
    }

    // No priority fee is priced. A relayer that recovers its own tip — a builder including its own sweep — would
    // otherwise be paid more per gas than the sweep cost it, which is padding at a profit. The tip an ordinary
    // relayer pays is absorbed by `approximateMinProfit`.
    uint256 gasPrice = Math.min(tx.gasprice, block.basefee);
    if (gasPrice <= cfg.startPriceWei) {
      // Gas is cheap enough that the sender-funded fee covers the sweep on its own.
      return 0;
    }

    // 1. Cost in USD of the gas this sweep burnt, priced a notch under what the relayer pays for it.
    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    // Bad reading (negative, dated ahead of the block, or stale): set subsidy to 0. The forward check comes first so
    // a feed answering ahead of the chain quotes nothing rather than reverting the sweep on the subtraction.
    if (usdPerEth < 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_PRICE_AGE) {
      return 0;
    }
    uint256 measured = Math.min(_measuredGasUsed, MAX_PRICED_SWEEP_GAS);
    uint256 sweepGas = measured - Math.min(REFUND_ALLOWANCE, measured / 5);
    uint256 depositGasCostUsd =
      (sweepGas * (gasPrice - cfg.startPriceWei) * uint256(usdPerEth) * 10 ** TOKEN_DECIMALS)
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

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
