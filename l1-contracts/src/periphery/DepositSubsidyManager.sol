// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {IDepositSubsidyManager} from "./interfaces/IDepositSubsidyManager.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {SIPABase} from "./SIPABase.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Subsidy manager exists to ensure that deposit relaying stays profitable even in expensive network
/// conditions (within limits).
///
/// @dev Farm-safety is an economic bound, not a caller identity: no caller is ever refunded more than its tx
///      irrevocably pays, so no sweep is profitable in itself. Two refund paths, one bound:
///        - `sweepWithRefund`: a codeless EOA transacts here directly, so `msg.data` IS the tx calldata. The
///          manager meters intrinsic + calldata + execution and credits
///          `max(4/5 x (21000 + 4·tokens + exec), 21000 + 10·tokens)` — a tx refunds at most a fifth of its gross
///          gas (EIP-3529), and the EIP-7623 floor binds after refunds, so both legs lower-bound the payment.
///        - `depositSubsidy` (the Pool's inner quote, for sweeps not entered here): only the Pool-measured
///          execution is visible, credited at `4/5 x measured + MEASURED_GAS_OVERHEAD`, the allowance standing in
///          for the burn the window cannot see.
///      In both, `approximateMinProfit <= minFee` keeps the margin from surviving a self-sweeper's fee wash,
///      `max` caps the per-deposit payout so inflated work drains the budget slower than the attacker spends, and
///      the residual is zero-profit budget burn by sweeping genuine deposits at the floor. Intent-side `_execute`
///      gas is the fee's job, not the subsidy's. Pricing is fixed per deployment: changing it is a new manager
///      plus a relayer re-point — nothing on-chain pins the manager address.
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

  /// @notice Everything `sweepWithRefund` needs to (deploy and) sweep one SIPA. The clone args mirror
  ///         `SIPAFactory.deploySIPA`; `intentHash` is derived from `intentData`. `factory` is caller-supplied:
  ///         the refund bound does not depend on the sweep being genuine, only on the gas being paid.
  struct SweepParams {
    SIPAFactory factory;
    address implementation;
    address recoveryAddress;
    uint256 rollupVersion;
    address depositPool;
    address depositFeeStore;
    bool resweepable;
    address token;
    bytes intentData;
    bytes proofs;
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

  /// @dev Gas credited on top of the discounted Pool measurement for the per-call burn its window cannot see
  ///      (calldata, call dispatch, the reward payout). MUST stay below four fifths of that burn's real floor or a
  ///      batched self-sweeper nets the excess. `sweepWithRefund` does not use it: there the tx is metered whole
  ///      and the small unmetered tail is absorbed by `approximateMinProfit`.
  uint256 public constant MEASURED_GAS_OVERHEAD = 25_000;

  /// @dev EIP-7623 gas accounting: base tx gas, standard per-token cost, and the post-refund per-token floor.
  uint256 internal constant TX_BASE_GAS = 21_000;
  uint256 internal constant CALLDATA_TOKEN_GAS = 4;
  uint256 internal constant FLOOR_TOKEN_GAS = 10;

  /// @dev Transient flag set around the forwarded sweep so the Pool's inner `depositSubsidy` quote returns zero:
  ///      the top-level entry pays the whole refund itself, exactly once.
  bytes32 internal constant SWEEPING_SLOT = keccak256("DepositSubsidyManager.sweeping");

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

  /// @notice Deploy (if absent) and sweep one SIPA, refunding the caller the metered cost of this very transaction.
  ///         Restricted to a codeless EOA calling top-level: that is what makes `msg.data` the tx calldata and the
  ///         meter honest — a delegated (EIP-7702) origin has code and could fabricate fat calldata in an inner
  ///         frame. The sender-funded fee still flows to the caller inside the sweep; the inner Pool quote is
  ///         suppressed for the duration so this refund is the only subsidy paid.
  function sweepWithRefund(SweepParams calldata _p) external returns (uint256 subsidy) {
    require(msg.sender == tx.origin && tx.origin.code.length == 0, Errors.DepositSubsidyManager__NotTopLevel());
    uint256 startGas = gasleft();

    bytes32 intentHash = keccak256(_p.intentData);
    address sipa = _p.factory
      .predictSIPA(
        _p.implementation,
        intentHash,
        _p.recoveryAddress,
        _p.rollupVersion,
        _p.depositPool,
        _p.depositFeeStore,
        _p.resweepable
      );
    if (sipa.code.length == 0) {
      _p.factory
        .deploySIPA(
          _p.implementation,
          intentHash,
          _p.recoveryAddress,
          _p.rollupVersion,
          _p.depositPool,
          _p.depositFeeStore,
          _p.resweepable
        );
    }

    uint256 tokens = _calldataTokens();

    bytes32 sweepingSlot = SWEEPING_SLOT;
    assembly {
      tstore(sweepingSlot, 1)
    }
    SIPABase(sipa).sweep(_p.token, msg.sender, address(this), _p.intentData, _p.proofs);
    assembly {
      tstore(sweepingSlot, 0)
    }

    uint256 execGas = startGas - gasleft();
    subsidy = refundQuote(tokens, execGas, IDepositFeeStore(_p.depositFeeStore).depositFee(TOKEN));
    if (subsidy > 0) {
      TOKEN.safeTransfer(msg.sender, subsidy);
    }
  }

  /// @notice Refund for a metered top-level sweep: `_tokens` EIP-7623 calldata tokens, `_execGas` measured
  ///         execution, `_fee` the sender-funded fee the relayer already receives. Also the off-chain quote for a
  ///         relayer estimating a `sweepWithRefund` payout.
  function refundQuote(uint256 _tokens, uint256 _execGas, uint256 _fee) public view returns (uint256) {
    // Standard schedule discounted by the EIP-3529 refund cap, or the refund-immune EIP-7623 floor: each leg
    // lower-bounds what the tx irrevocably pays, so their max does too.
    uint256 credited = Math.max(
      (4 * (TX_BASE_GAS + CALLDATA_TOKEN_GAS * _tokens + _execGas)) / 5, TX_BASE_GAS + FLOOR_TOKEN_GAS * _tokens
    );
    return _quote(credited, _fee);
  }

  /// @inheritdoc IDepositSubsidyManager
  function depositSubsidy(address _portal, IERC20, uint256 _fee, uint256 _gasUsed)
    external
    view
    override
    returns (uint256)
  {
    require(_portal == PORTAL, Errors.DepositSubsidyManager__WrongPortal());
    bytes32 sweepingSlot = SWEEPING_SLOT;
    bool sweeping;
    assembly {
      sweeping := tload(sweepingSlot)
    }
    if (sweeping) {
      return 0;
    }
    // Four fifths of the Pool's measurement (EIP-3529: a tx refunds at most a fifth of its gross gas, and the
    // flow's own transient slots refund on clearing) plus the allowance for the burn the window cannot see.
    return _quote((_gasUsed * 4) / 5 + MEASURED_GAS_OVERHEAD, _fee);
  }

  /// @dev Price `_creditedGas` at basefee through the feed and quote `min(cost + margin - fee, max, budget)`,
  ///      zero below the fee floor or on a bad feed reading.
  function _quote(uint256 _creditedGas, uint256 _fee) internal view returns (uint256) {
    Config memory cfg = $depositConfig;

    // The fee floor avoids farming; farm-safe while minFee >= approximateMinProfit.
    if (_fee < cfg.minFee) {
      return 0;
    }

    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    // Bad reading (negative/stale): set subsidy to 0.
    if (usdPerEth < 0 || block.timestamp - updatedAt > MAX_PRICE_AGE) {
      return 0;
    }
    uint256 gasCostUsd =
      (_creditedGas * block.basefee * uint256(usdPerEth) * 10 ** TOKEN_DECIMALS) / (1e18 * 10 ** PRICE_FEED.decimals());

    uint256 minRelayerPayout = gasCostUsd + cfg.approximateMinProfit;
    if (minRelayerPayout <= _fee) {
      // The fee alone already pays the relayer enough, so there is no shortfall to subsidize.
      return 0;
    }

    uint256 subsidy = Math.min(minRelayerPayout - _fee, cfg.max);
    return Math.min(subsidy, TOKEN.balanceOf(address(this)));
  }

  /// @dev EIP-7623 tokens of this call's `msg.data`: zeros + 4x nonzeros, so `length + 3 x nonzeros`. Valid as the
  ///      tx's calldata metric only because `sweepWithRefund` proves it runs top-level. Word-parallel count: fold
  ///      each byte's bits onto its LSB (shifts of 1+2+4 < 8 never cross a byte boundary), mask the LSB lane, then
  ///      sum the 32 byte-lanes into the product's top byte.
  function _calldataTokens() internal pure returns (uint256) {
    uint256 nonzero;
    assembly {
      let lanes := 0x0101010101010101010101010101010101010101010101010101010101010101
      let len := calldatasize()
      for { let i := 0 } lt(i, len) { i := add(i, 32) } {
        let m := calldataload(i) // zero-padded past the end, so padding never counts
        m := or(m, shr(1, m))
        m := or(m, shr(2, m))
        m := or(m, shr(4, m))
        m := and(m, lanes)
        nonzero := add(nonzero, shr(248, mul(m, lanes)))
      }
    }
    return msg.data.length + 3 * nonzero;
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
