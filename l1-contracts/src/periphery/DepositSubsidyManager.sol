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

/// @notice Subsidy manager exists to ensure that relaying a sweep stays profitable even in expensive network
/// conditions (within limits). A relayer earns the subsidy by sweeping through `sweepForSubsidy`; sweeping a SIPA
/// directly still bridges the deposit and still pays the sender-funded fee, it just earns nothing on top.
///
/// @dev Subsidy security model — why the quote is keyed on the intent, and why `approximateMinProfit` must stay
///      below the fee:
///
///      Whoever drives a sweep can try to farm the subsidy by being both depositor and relayer: fund your own SIPA
///      and sweep it yourself. The fee is a wash (paid out of the deposit, received back as the relayer), so the
///      farmer nets `subsidy - actual gas` per sweep. The subsidy pays `priced cost + approximateMinProfit - fee`,
///      so two conditions bound that net:
///        1. the priced gas must not exceed what the sweep actually cost. The sweep is clocked with `gasleft()`
///           deltas around it, so an expensive intent prices itself and a cheap one is paid cheaply — a warm
///           batched re-sweep earns what a warm batched re-sweep costs, which is what closes the deposit farm.
///        2. `approximateMinProfit <= fee` — otherwise every self-sweep nets the difference, which is why
///           `setDepositConfig` refuses a config that breaks it.
///
///      Padding earns nothing and is bounded twice over. The quote pays at `min(tx.gasprice, block.basefee)` and
///      prices no priority fee, so a farmer who burns gas inside the sweep is paid exactly what that gas cost them
///      — the payout moves, their net does not — and a block builder recovering its own tip is never paid more per
///      unit of gas than the sweep cost it. What padding can still do is spend the budget at par, so
///      `_sweepGasCeilingFor` caps the payout at each intent's TYPICAL cost: beyond that ceiling the meter stops,
///      and the exposure per sweep is bounded by the ceiling and by `cfg.max` above it.
///
///      The intrinsic 21,000 and the calldata are deliberately not priced: a relayer batches sweeps through
///      Multicall3 until the intrinsic amortizes to nothing, and a model that charged for it anyway would pay a
///      batching farmer the difference. The clone deployment a first sweep is submitted alongside is left out for
///      the same reason — it is a sibling call in the batch, and a warm re-sweep does none of it.
///
///      One exclusion is not deliberate, and is worth naming as such. The window opens at `_sipa.sweep` and closes
///      when it returns, so the manager's own frame — the admission gate, the fee and feed reads, the quote, the
///      payout transfer — is never metered: some 17,000 gas on a warm sweep and 39,000 on a cold one. That is real
///      relayer cost nobody prices, and after the refund allowance it is the largest shortfall left on an honest
///      sweep. Closing it means widening the window and pricing the tail that follows it, which is its own change.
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

  /// @notice Largest `decimals()` whose power of ten still fits a uint256. `decimals()` is the feed's to report and
  ///         a larger one would revert the sweep on the exponentiation, so it is rejected as a bad reading instead.
  uint8 internal constant MAX_FEED_DECIMALS = 77;

  /// @notice The EIP-3529 refund a sweep earns, which the measurement counts as spent and the relayer never pays.
  ///
  /// @dev    A sweep sets storage from zero and clears it again inside one transaction — the SIPA's allowance to the
  ///         Pool, and the Pool's holding of the deposit on its way through — each worth 19,900, and it clears the
  ///         SIPA's own balance on top of that. The `/5` mirrors the EVM's own cap of a fifth of the gas used, so a
  ///         small sweep is discounted by what it can actually reclaim rather than by the whole allowance. Erring
  ///         high is the safe direction: it under-subsidizes, where erring low pays a farmer the difference.
  uint256 public constant REFUND_ALLOWANCE = 60_000;

  /// @notice Ceiling on what a plain deposit sweep is paid, and on the two mainnet stables that reach the portal
  ///         token through a single Curve 3pool hop.
  ///
  /// @dev    A ceiling, not a model: the sweep is measured, and this only caps what the measurement may earn.
  ///         Set at the TYPICAL sweep — an honest first sweep with the contracts it touches cold, 217,293 gas
  ///         measured in `sweepGas.t.sol` — so an honest sweep is not clipped while padding past it earns nothing.
  ///
  ///         Pricing the typical case is what measurement buys. A ceiling-only model would hand a warm batched
  ///         re-sweep (measured at 179,933) the difference every time; the meter is what stops that, and the
  ///         ceiling is what stops a farmer inflating the meter without bound.
  ///
  ///         The stable routes are this base plus the marginal of the single 3pool hop into the portal token,
  ///         measured on a mainnet fork against the real Curve 3pool at +143,349 for USDC and +147,538 for USDT —
  ///         a cold hop, which is what a standalone sweep pays. `Pool.depositSwap.fork.t.sol` holds the figures.
  uint256 public constant SWEEP_GAS_DEPOSIT_CEILING = 218_000;
  uint256 public constant SWEEP_GAS_DEPOSIT_USDC_CEILING = 362_000;
  uint256 public constant SWEEP_GAS_DEPOSIT_USDT_CEILING = 366_000;

  /// @notice Ceiling on what a registration sweep is paid.
  ///
  /// @dev    Set at the TYPICAL registration, 511,707 gas in `sweepGas.t.sol`. Almost every real registration
  ///         is an owner's first: it deploys their 4337 account and notifies the name portal. A registration whose
  ///         owner account already exists and which names no L2 recipient skips both legs and is measurably cheaper,
  ///         391,407 — and under measurement that cheaper one is simply paid less, rather than being the
  ///         figure everyone else is priced at.
  ///
  ///         That is the asymmetry measurement removes. A ceiling-only model had to choose between under-paying
  ///         nearly every real registration and leaving a farm open, and chose the former on the strength of the
  ///         NameClaim issuance bound. The meter no longer needs that bound to be safe; issuance still limits how
  ///         many registration sweeps can be driven at all, which now bounds total exposure rather than per-sweep
  ///         profit.
  uint256 public constant SWEEP_GAS_REGISTRATION_CEILING = 512_000;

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

  /// @notice Set the deposit pricing. The require is one half of the farm-safety invariant, enforced here rather
  ///         than left to the deploy: a profit target above the fee floor is collectable on every self-sweep. The
  ///         other half is the meter, capped per intent by `_sweepGasCeilingFor`, which the contract's own docs
  ///         argue.
  function setDepositConfig(uint128 _approximateMinProfit, uint128 _max, uint128 _minFee) external onlyOwner {
    require(
      _approximateMinProfit <= _minFee,
      Errors.DepositSubsidyManager__ProfitAboveFeeFloor(_approximateMinProfit, _minFee)
    );

    $depositConfig = Config({approximateMinProfit: _approximateMinProfit, max: _max, minFee: _minFee});
    emit DepositConfigSet(_approximateMinProfit, _max, _minFee);
  }

  /**
   * @notice Sweep `_sipa` and pay `_relayer` the subsidy the sweep earns. Permissionless: anyone may drive a sweep,
   *         and the relayer they name is paid.
   *
   * @dev    Admission and pricing come from the same lookup. `sipaIntentOf` re-derives the caller's address against
   *         the implementation its own code names, so a non-clone and a clone of an unblessed implementation both
   *         come back `None`; the intent it returns for everything else is the family the implementation declared,
   *         which is what the quote is keyed on.
   *
   *         The pool check is the second gate: without it a clone bound to another rollup version would sweep into
   *         that version's pool and bill this budget.
   *
   *         `nonReentrant` covers the one case the pricing cannot survive: a sweep nested inside a sweep would be
   *         paid on its own quote and again as part of the enclosing one.
   */
  function sweepForSubsidy(
    ISIPA _sipa,
    address _token,
    address _relayer,
    bytes calldata _intentData,
    bytes calldata _proofs
  ) external nonReentrant returns (uint256 subsidy) {
    // The window opens here, not at the sweep: the admission gate, the pool check and the fee read are gas the
    // relayer pays to drive this sweep and nothing else. Only the tail after the sweep — the feed read, the quote
    // and the transfer — falls outside a delta that has to close before the quote can be computed.
    uint256 startGas = gasleft();

    SIPABase.Intent intent = SIPA_FACTORY.sipaIntentOf(address(_sipa));
    require(intent != SIPABase.Intent.None, Errors.DepositSubsidyManager__NotASIPA(address(_sipa)));
    require(address(_sipa.depositPool()) == POOL, Errors.DepositSubsidyManager__SIPABoundToAnotherPool(address(_sipa)));

    // The blessed implementation's own fee, which is the very number `_route` hands the Pool inside the sweep —
    // one immutable read twice, so the figure the deposit pays and the figure this quote prices cannot diverge.
    uint256 fee = _sipa.depositFee();
    _sipa.sweep(_token, _relayer, _intentData, _proofs);
    subsidy = quoteSubsidy(fee, _pricedSweepGas(intent, _token, startGas - gasleft()));

    if (subsidy > 0) {
      TOKEN.safeTransfer(_relayer, subsidy);
    }
  }

  /// @dev What the measurement is allowed to claim. The refund allowance comes off first, because the measurement is
  ///      gross and the relayer pays net — EIP-3529 settles the refund after `gasleft()` has stopped looking. The cap
  ///      then bounds the payout rather than the reading, which is what puts the ceiling on the same scale as every
  ///      measured figure in `sweepGas.t.sol`: those net the refund off too.
  function _pricedSweepGas(SIPABase.Intent _intent, address _token, uint256 _measured) internal view returns (uint256) {
    uint256 ceiling = _sweepGasCeilingFor(_intent, _token);
    if (ceiling == 0) {
      return 0;
    }
    return Math.min(_measured - Math.min(REFUND_ALLOWANCE, _measured / 5), ceiling);
  }

  /// @dev Payout ceiling per intent and sent token; zero means the sweep draws no subsidy rather than reverting.
  ///      `RegistrationController.register` pins the sent token to its fee token, so a registration needs one entry.
  ///      The USDC/USDT addresses are mainnet ones, so off mainnet those tokens simply quote nothing.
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

  /// @notice The subsidy a sweep priced at `_sweepGas` earns, given the `_fee` it paid. `sweepForSubsidy` supplies
  ///         what the sweep metered, capped at its intent's ceiling; an off-chain caller can quote any figure, for
  ///         sizing and for monitoring. Quoting a ceiling bounds what an intent can ever draw, which is the figure
  ///         to size a budget or an alert on — what a given sweep draws is only known by running it.
  ///
  ///         This manager serves one portal, pinned at construction, so it takes no portal argument. Its withdrawal
  ///         sibling does, and needs it: `Pool.processWithdrawals` takes the portal and the manager from its caller.
  function quoteSubsidy(uint256 _fee, uint256 _sweepGas) public view returns (uint256) {
    Config memory cfg = $depositConfig;

    // A sent token with no gas model draws no subsidy rather than blocking the sweep. The fee floor avoids
    // farming; farm-safe while minFee >= _approximateMinProfit.
    if (_sweepGas == 0 || _fee < cfg.minFee) {
      return 0;
    }

    // No priority fee is priced. A relayer that recovers its own tip — a builder including its own sweep — would
    // otherwise be paid more per gas than the sweep cost it, which is padding at a profit. The tip an ordinary
    // relayer pays is absorbed by `approximateMinProfit`.
    uint256 gasPrice = Math.min(tx.gasprice, block.basefee);

    // 1. Cost in USD of the gas this sweep is priced at.
    // A bad feed reading prices the rate at zero, which leaves the quote at the profit target the fee floor above
    // already covers, rather than reverting the sweep. The gas leg divides the rate back down inside `mulDiv`'s
    // 512-bit intermediate, so an answer far above any real ETH price costs the subsidy rather than the deposit.
    uint256 depositGasCostUsd = Math.mulDiv(_sweepGas * gasPrice, _tokenWeiPerEth(), 1e18);

    // 2. Now we compute the subsidy
    uint256 minRelayerPayout = depositGasCostUsd + cfg.approximateMinProfit;
    if (minRelayerPayout <= _fee) {
      // The fee alone already pays the relayer enough, so there is no shortfall to subsidize.
      return 0;
    }

    uint256 subsidy = Math.min(minRelayerPayout - _fee, cfg.max);
    return Math.min(subsidy, TOKEN.balanceOf(address(this)));
  }

  /// @notice Token base-units per 1 ETH, priced from the Chainlink ETH/USD feed (token treated as USD-pegged).
  function _tokenWeiPerEth() internal view returns (uint256) {
    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    uint8 feedDecimals = PRICE_FEED.decimals();
    // Bad reading (negative, dated ahead of the block, stale, or scaled past what a power of ten holds): set the rate
    // to 0. The forward check comes first so a feed answering ahead of the chain zeroes the quote rather than
    // reverting the whole sweep on the subtraction.
    if (
      usdPerEth < 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_PRICE_AGE
        || feedDecimals > MAX_FEED_DECIMALS
    ) {
      return 0;
    }
    return Math.mulDiv(uint256(usdPerEth), 10 ** TOKEN_DECIMALS, 10 ** feedDecimals);
  }

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
