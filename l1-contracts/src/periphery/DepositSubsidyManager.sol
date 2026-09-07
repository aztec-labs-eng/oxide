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
///      farmer nets `subsidy - actual gas` per sweep. The subsidy pays `modeled cost + approximateMinProfit - fee`,
///      so two conditions bound that net:
///        1. the modeled gas must not exceed what the sweep can be made to cost — `_sweepGasFor` is where that is
///           decided, and the two intents are bounded by different things, so it is decided differently for each.
///           The constants carry the argument.
///        2. `approximateMinProfit <= fee` — otherwise every self-sweep nets the difference, which is why
///           `setDepositConfig` refuses a config that breaks it.
///
///      Padding is not a threat the way it was under a measurement: the quote is the intent's constant, so gas burnt
///      inside the sweep cannot move the payout at all. `startPriceWei` remains the margin the quote keeps below what
///      the relayer paid per unit of gas, which is what stops a relayer that recovers its own priority fee — a block
///      builder including its own sweep — from being paid more per gas than the sweep cost it. That is also why the
///      quote prices no priority fee at all.
///
///      The intrinsic 21,000 and the calldata are deliberately not priced: a relayer batches sweeps through
///      Multicall3 until the intrinsic amortizes to nothing, and a model that charged for it anyway would pay a
///      batching farmer the difference. The clone deployment a first sweep is submitted alongside is left out for
///      the same reason — it is a sibling call in the batch, and a warm re-sweep does none of it.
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

  /// @notice Largest `decimals()` whose power of ten still fits a uint256. `decimals()` is the feed's to report and
  ///         a larger one would revert the sweep on the exponentiation, so it is rejected as a bad reading instead.
  uint8 internal constant MAX_FEED_DECIMALS = 77;

  /// @notice Modeled gas of a plain deposit sweep, and of the two mainnet stables that reach the portal token
  ///         through a single Curve 3pool hop.
  ///
  /// @dev    Pinned at the CHEAPEST achievable deposit sweep, because a deposit farm is bounded by economics and
  ///         nothing else: SIPA addresses are permissionless, so anyone can derive one, fund it, sweep it and repeat
  ///         until the budget drains. Pricing any dearer regime would hand that farmer the difference every time.
  ///         The cheapest regime is a warm batched re-sweep — SIPA already deployed, every slot the sweep touches
  ///         warmed by an identical earlier sweep — measured at 179,588 gas in `sweepGas.t.sol`.
  ///
  ///         An honest first sweep costs more (some 216,900, before the clone deployment and the intrinsic it is
  ///         submitted with) and that shortfall is deliberately left to the sender-funded fee: the manager cannot
  ///         tell a first sweep from a re-sweep, so pricing the dearer one would reopen the farm.
  ///
  ///         The stable routes are this base plus the measured marginal of the single 3pool hop into the portal
  ///         token; that hop is unchanged, so the marginals carry over from the fork measurement that set them.
  uint256 public constant SWEEP_GAS_DEPOSIT = 174_000;
  uint256 public constant SWEEP_GAS_DEPOSIT_USDC = 224_000;
  uint256 public constant SWEEP_GAS_DEPOSIT_USDT = 223_000;

  /// @notice Modeled gas of a registration sweep.
  ///
  /// @dev    Pinned near the TYPICAL registration rather than the cheapest one. That asymmetry against
  ///         `SWEEP_GAS_DEPOSIT` is deliberate, and it rests on registrations not being freely repeatable.
  ///
  ///         Each registration consumes a NameClaim the domain owner signed over `(nameHash, owner)`, and
  ///         `NameRegistry.claimName` additionally refuses an owner that already holds a name. So the number of
  ///         registration sweeps that can ever be driven is the number of claims the operator has issued — the bound
  ///         is issuance, not economics, which is what buys the room to price the typical case instead of the floor.
  ///
  ///         That matters because almost every real registration is an owner's first: it deploys their 4337 account
  ///         and notifies the name portal. A registration whose owner account already exists and which names no L2
  ///         recipient skips both legs and is measurably cheaper. Pricing that cheaper case would under-pay nearly
  ///         every registration that actually happens, which is what makes third-party relayers decline them.
  ///
  ///         Measured in `DepositSubsidyManager.sweepGas.t.sol`: a typical registration costs some 511,200 gas and
  ///         the cheapest achievable one some 390,900. 511,000 sits just under the first, which is what keeps a
  ///         relayer whole up to the deposit config's ceiling — pricing the cheapest case instead would put a
  ///         registration under water above about 2 gwei and relayers would decline them.
  ///
  ///         Pricing above the cheapest case is what the issuance bound buys. At the registration sweep fee it does
  ///         not currently cost anything: the fee is subtracted from the quote, so a self-funded registration sweep
  ///         is loss-making even in the cheapest regime. Should that fee fall, the gap reopens and the bound is all
  ///         that closes it.
  ///
  ///         THIS DEPENDS ON HOW FREELY NAMECLAIMS ARE ISSUED. Loosening issuance — self-serve claims, an automated
  ///         signer, or a claim that does not bind a single owner — turns that per-claim cost into an open farm, and
  ///         this constant must come down to the cheapest achievable figure at the same time.
  uint256 public constant SWEEP_GAS_REGISTRATION = 511_000;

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
    SIPABase.Intent intent = SIPA_FACTORY.sipaIntentOf(address(_sipa));
    require(intent != SIPABase.Intent.None, Errors.DepositSubsidyManager__NotASIPA(address(_sipa)));
    require(address(_sipa.depositPool()) == POOL, Errors.DepositSubsidyManager__SIPABoundToAnotherPool(address(_sipa)));

    // The blessed implementation's own fee, which is the very number `_route` hands the Pool inside the sweep —
    // one immutable read twice, so the figure the deposit pays and the figure this quote prices cannot diverge.
    uint256 fee = _sipa.depositFee();

    _sipa.sweep(_token, _relayer, _intentData, _proofs);
    subsidy = quoteSubsidy(fee, _sweepGasFor(intent, _token));

    if (subsidy > 0) {
      TOKEN.safeTransfer(_relayer, subsidy);
    }
  }

  /// @dev Modeled gas per intent and sent token; zero means the sweep draws no subsidy rather than reverting.
  ///      `RegistrationController.register` pins the sent token to its fee token, so a registration needs one entry.
  ///      The USDC/USDT addresses are mainnet ones, so off mainnet those tokens simply quote nothing.
  function _sweepGasFor(SIPABase.Intent _intent, address _token) internal view returns (uint256) {
    if (_intent == SIPABase.Intent.Registration) {
      return SWEEP_GAS_REGISTRATION;
    }
    if (_token == address(TOKEN)) {
      return SWEEP_GAS_DEPOSIT;
    }
    if (_token == address(USDC)) {
      return SWEEP_GAS_DEPOSIT_USDC;
    }
    if (_token == address(USDT)) {
      return SWEEP_GAS_DEPOSIT_USDT;
    }
    return 0;
  }

  /// @notice The subsidy a sweep of `_sweepGas` modeled gas earns, given the `_fee` it paid. `sweepForSubsidy`
  ///         supplies the constant its intent is keyed to; an off-chain caller can quote any figure, for sizing and
  ///         for monitoring.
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
    if (gasPrice <= cfg.startPriceWei) {
      // Gas is cheap enough that the sender-funded fee covers the sweep on its own.
      return 0;
    }

    // 1. Cost in USD of the gas this intent's sweep is modeled at, priced a notch under what the relayer pays.
    // A bad feed reading prices the rate at zero, which leaves the quote at the profit target the fee floor above
    // already covers, rather than reverting the sweep. The gas leg divides the rate back down inside `mulDiv`'s
    // 512-bit intermediate, so an answer far above any real ETH price costs the subsidy rather than the deposit.
    uint256 depositGasCostUsd = Math.mulDiv(_sweepGas * (gasPrice - cfg.startPriceWei), _tokenWeiPerEth(), 1e18);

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
