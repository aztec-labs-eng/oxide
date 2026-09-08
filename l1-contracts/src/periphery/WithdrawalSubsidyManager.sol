// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IWithdrawalSubsidyManager} from "./interfaces/IWithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title WithdrawalSubsidyManager
/// @notice Tops up what a relayer earns for finalising withdrawals and refunds on one portal, so relaying stays
///         worth doing when gas is expensive, and pays a flat amount per prover claim to reward proving an epoch
///         early.
/// @dev A withdrawal or refund is gas-modeled: the quote pays the modeled gas of the batch at the price above which
///      the operation's own minimum tip stops covering it, and caps the result per operation. Prover claims are not
///      modeled and draw a configured flat amount each. Every quote is capped again by the balance held here.
contract WithdrawalSubsidyManager is IWithdrawalSubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  /// @notice The subsidy parameters, denominated in `TOKEN` except the two gas prices, which are in wei.
  struct Pricing {
    /// @notice Gas price above which a withdrawal starts drawing a subsidy.
    uint256 withdrawalSubsidyStartPriceWei;
    /// @notice Gas price above which a refund starts drawing a subsidy.
    uint256 refundSubsidyStartPriceWei;
    /// @notice Largest subsidy one withdrawal may draw.
    uint256 maxSubsidyPerWithdrawal;
    /// @notice Largest subsidy one refund may draw.
    uint256 maxSubsidyPerRefund;
    /// @notice Flat subsidy each prover claim draws.
    uint256 subsidyPerProverClaim;
  }

  /// @notice The portal this manager serves. A quote for any other is refused.
  address public immutable PORTAL;
  /// @notice The pool that portal pins, and the only address that may draw a payout.
  address public immutable POOL;
  /// @notice The token subsidies are paid in: the portal's underlying.
  IERC20 public immutable TOKEN;
  /// @notice Decimals of `TOKEN`.
  uint8 public immutable TOKEN_DECIMALS;

  /// @notice Chainlink ETH/USD feed, used to price gas in `TOKEN`, which is treated as USD-pegged.
  AggregatorV3Interface public immutable PRICE_FEED;

  /// @dev Oldest feed answer accepted. Should be at least the feed's heartbeat.
  uint256 internal constant MAX_PRICE_AGE = 1 hours;

  /// @dev Largest `decimals()` whose power of ten still fits a uint256. `decimals()` is the feed's to report, and a
  ///      larger one would revert the batch on the exponentiation, so it is treated as a bad reading instead.
  uint8 internal constant MAX_FEED_DECIMALS = 77;

  /// @notice Most priority fee a quote prices, whatever the relayer actually paid.
  uint256 public constant MAX_PRIORITY_FEE_WEI = 0.1 gwei;

  /// @notice Intrinsic transaction gas, which the caller's `gasleft()` measurement cannot see.
  uint256 public constant TX_OVERHEAD_GAS = 58_000;
  /// @notice Calldata gas of one withdrawal operation, its Merkle path priced separately.
  uint256 public constant WITHDRAWAL_OP_BASE_GAS = 6000;
  /// @notice Calldata gas of one refund operation, which carries a Honk proof of some 7.8KB.
  uint256 public constant REFUND_OP_BASE_GAS = 110_000;

  /// @notice Calldata gas of one step of an operation's Merkle path.
  uint256 public constant PER_PATH_STEP_GAS = 512;

  uint256 public $withdrawalSubsidyStartPriceWei;
  uint256 public $refundSubsidyStartPriceWei;
  uint256 public $maxSubsidyPerWithdrawal;
  uint256 public $maxSubsidyPerRefund;
  uint256 public $subsidyPerProverClaim;

  /// @param _owner Address allowed to set pricing and withdraw the balance.
  /// @param _portal Portal this manager serves; the pool and token are read off it.
  /// @param _priceFeed Chainlink ETH/USD feed.
  constructor(address _owner, address _portal, AggregatorV3Interface _priceFeed) Ownable(_owner) {
    require(address(_priceFeed).code.length > 0, Errors.WithdrawalSubsidyManager__FeedWithoutCode());
    ITippedPortal portal = ITippedPortal(_portal);
    PORTAL = _portal;
    POOL = portal.POOL();
    IERC20 token = portal.UNDERLYING();
    TOKEN = token;
    TOKEN_DECIMALS = IERC20Metadata(address(token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  /// @notice Set the subsidy parameters. Owner-only.
  /// @param _p The new pricing, applied whole.
  function setPricing(Pricing calldata _p) external onlyOwner {
    $withdrawalSubsidyStartPriceWei = _p.withdrawalSubsidyStartPriceWei;
    $refundSubsidyStartPriceWei = _p.refundSubsidyStartPriceWei;
    $maxSubsidyPerWithdrawal = _p.maxSubsidyPerWithdrawal;
    $maxSubsidyPerRefund = _p.maxSubsidyPerRefund;
    $subsidyPerProverClaim = _p.subsidyPerProverClaim;
  }

  /// @inheritdoc IWithdrawalSubsidyManager
  /// @dev Prices gas at `min(tx.gasprice, block.basefee + MAX_PRIORITY_FEE_WEI)` and pays for the part of it above
  ///      the start price, which is the point where the operation's minimum tip stops covering the cost. Below that
  ///      price the batch draws nothing. A feed answer that fails its checks prices the gas at zero rather than
  ///      reverting the batch.
  function batchWithdrawalSubsidy(
    address _portal,
    uint256 _numNonRevertedOperations,
    uint256 _totalPathLength,
    uint256 _measuredGasUsed
  ) external view override returns (uint256) {
    require(_portal == PORTAL, Errors.WithdrawalSubsidyManager__WrongPortal());
    if (_numNonRevertedOperations == 0) {
      return 0;
    }

    uint256 startPriceWei;
    uint256 maxSubsidyPerOperation;
    uint256 perOpBaseGas;
    if (ITippedPortal(PORTAL).$frozen()) {
      // A frozen portal prices every operation as a refund, including a plain withdrawal that reached the Outbox
      // before the freeze. Overpaying those is farmable, but there are few of them and threading the distinction
      // through per operation is not worth the clutter.
      (startPriceWei, maxSubsidyPerOperation, perOpBaseGas) =
        ($refundSubsidyStartPriceWei, $maxSubsidyPerRefund, REFUND_OP_BASE_GAS);
    } else {
      (startPriceWei, maxSubsidyPerOperation, perOpBaseGas) =
        ($withdrawalSubsidyStartPriceWei, $maxSubsidyPerWithdrawal, WITHDRAWAL_OP_BASE_GAS);
    }

    uint256 gasPrice = Math.min(tx.gasprice, block.basefee + MAX_PRIORITY_FEE_WEI);
    if (gasPrice <= startPriceWei) {
      return 0;
    }

    uint256 totalGas =
      _measuredGasUsed + TX_OVERHEAD_GAS + _numNonRevertedOperations * perOpBaseGas + PER_PATH_STEP_GAS
      * _totalPathLength;

    uint256 quoted = Math.mulDiv(totalGas * (gasPrice - startPriceWei), _tokenWeiPerEth(), 1e18);
    quoted = Math.min(quoted, _numNonRevertedOperations * maxSubsidyPerOperation);
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  /// @inheritdoc IWithdrawalSubsidyManager
  function batchProverSubsidy(uint256 _numClaims) external view override returns (uint256) {
    uint256 quoted = _numClaims * $subsidyPerProverClaim;
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  /// @inheritdoc IWithdrawalSubsidyManager
  /// @dev Pool-only, and only in `TOKEN`. The amount is not re-quoted here: the Pool passes back what it was just
  ///      quoted.
  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == POOL, Errors.WithdrawalSubsidyManager__UnauthorizedPool());
    require(address(_token) == address(TOKEN), Errors.WithdrawalSubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
  }

  /// @notice Base units of `TOKEN` per 1 ETH, from the ETH/USD feed.
  /// @dev Returns zero for an answer that is negative, dated ahead of the block, older than `MAX_PRICE_AGE`, or
  ///      scaled past what a power of ten holds, so a bad feed zeroes the quote instead of reverting the batch. The
  ///      forward-dating check comes first, so an answer ahead of the chain does not underflow the staleness
  ///      subtraction.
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

  /// @notice Send the whole `TOKEN` balance to the owner. Owner-only.
  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
