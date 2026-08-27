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
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Subsidy manager exists to soften the gas cost of withdrawal processing and is incentivizing early epoch
/// proofs.
///
/// @dev For withdrawals and refunds the subsidy computes gas cost of submitting, and then computes how much to
///      subsidize based on the min tip of 0.1 USD - it tries to keep relaying profitable even at gas prices above
///      this threshold. Then we take this value and we cap it to a per-operation configured maxima.
///      Prover claims are not gas-modeled: they pay a flat configured amount per claim (see `batchProverSubsidy`).
contract WithdrawalSubsidyManager is IWithdrawalSubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  struct Pricing {
    // At which gas price the subsidy starts kicking in
    uint256 withdrawalSubsidyStartPriceWei;
    uint256 refundSubsidyStartPriceWei;
    // Max subsidy per op type
    uint256 maxSubsidyPerWithdrawal;
    uint256 maxSubsidyPerRefund;
    // Flat subsidy paid per prover claim
    uint256 subsidyPerProverClaim;
  }

  address public immutable PORTAL;
  address public immutable POOL;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;

  // Chainlink ETH/USD feed used to price the ETH gas cost in the (USD-pegged) token.
  AggregatorV3Interface public immutable PRICE_FEED;
  // Max age of a feed answer before it is rejected as stale. Should be >= the feed's heartbeat.
  uint256 internal constant MAX_PRICE_AGE = 1 hours;

  // Cap on the relayer-chosen priority fee
  uint256 public constant MAX_PRIORITY_FEE_WEI = 0.1 gwei;

  // The intrinsic tx overhead gas that `gasleft()` doesn't see
  uint256 public constant TX_OVERHEAD_GAS = 58_000;
  // Calldata gas of one withdrawal operation, without its Merkle path (priced separately).
  uint256 public constant WITHDRAWAL_OP_BASE_GAS = 6000;
  // Calldata gas of one refund operation (a refund carries a ~7.8KB Honk proof in calldata).
  uint256 public constant REFUND_OP_BASE_GAS = 110_000;

  // Calldata gas of one step of an operation's Merkle path.
  uint256 public constant PER_PATH_STEP_GAS = 512;

  uint256 public $withdrawalSubsidyStartPriceWei;
  uint256 public $refundSubsidyStartPriceWei;
  uint256 public $maxSubsidyPerWithdrawal;
  uint256 public $maxSubsidyPerRefund;
  uint256 public $subsidyPerProverClaim;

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

  function setPricing(Pricing calldata _p) external onlyOwner {
    $withdrawalSubsidyStartPriceWei = _p.withdrawalSubsidyStartPriceWei;
    $refundSubsidyStartPriceWei = _p.refundSubsidyStartPriceWei;
    $maxSubsidyPerWithdrawal = _p.maxSubsidyPerWithdrawal;
    $maxSubsidyPerRefund = _p.maxSubsidyPerRefund;
    $subsidyPerProverClaim = _p.subsidyPerProverClaim;
  }

  /// @dev The quote pays the modeled gas of the batch and the subsidy kicks in at a gas price at which the minimum tip
  /// of 0.1 USD no longer covers the gas cost. Anything above that minimum tip is relayer profit.
  function batchWithdrawalSubsidy(
    address _portal,
    bytes4[] calldata _operationSelectors,
    uint256 _totalPathLength,
    uint256 _measuredGasUsed
  ) external view override returns (uint256) {
    require(_portal == PORTAL, Errors.WithdrawalSubsidyManager__WrongPortal());
    if (_operationSelectors.length == 0) {
      return 0;
    }

    (uint256 numWithdrawals, uint256 numRefunds) = _classify(_operationSelectors);
    uint256 withdrawalGas = numWithdrawals * WITHDRAWAL_OP_BASE_GAS;
    uint256 refundGas = numRefunds * REFUND_OP_BASE_GAS;

    uint256 gasPrice = Math.min(tx.gasprice, block.basefee + MAX_PRIORITY_FEE_WEI);
    (uint256 startPriceWei, uint256 maxSubsidy) =
      _kickInAndCap(numWithdrawals, numRefunds, withdrawalGas, refundGas, gasPrice);

    if (gasPrice <= startPriceWei) {
      // Gas price is below the need of subsidy. The 0.1 USD min tip covers the cost.
      return 0;
    }

    uint256 totalGas =
      _measuredGasUsed + TX_OVERHEAD_GAS + withdrawalGas + refundGas + PER_PATH_STEP_GAS * _totalPathLength;

    // A bad feed reading prices the rate at zero, which zeroes the quote rather than reverting the batch.
    uint256 quoted = Math.mulDiv(totalGas * (gasPrice - startPriceWei), _tokenWeiPerEth(), 1e18);
    quoted = Math.min(quoted, maxSubsidy);
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  /// @notice Split the batch into the two operation types - plain withdrawal and refund - the gas model prices
  ///         them differently.
  function _classify(bytes4[] calldata _operationSelectors)
    internal
    pure
    returns (uint256 numWithdrawals, uint256 numRefunds)
  {
    for (uint256 i = 0; i < _operationSelectors.length; i++) {
      bytes4 selector = _operationSelectors[i];
      if (
        selector == IOxidePortal.refundFrozenNotes.selector || selector == IOxidePortal.refundFrozenDeposit.selector
          || selector == IOxidePortal.refundUnprocessedDeposit.selector
      ) {
        numRefunds++;
      } else {
        numWithdrawals++;
      }
    }
  }

  /// @notice Returns the gas price at which the subsidy starts to apply, and the maximum token amount that can be
  ///         paid for the batch.
  function _kickInAndCap(
    uint256 _numWithdrawals,
    uint256 _numRefunds,
    uint256 _withdrawalGas,
    uint256 _refundGas,
    uint256 _gasPrice
  ) internal view returns (uint256 startPriceWei, uint256 maxSubsidy) {
    uint256 withdrawalStart = $withdrawalSubsidyStartPriceWei;
    if (_numRefunds == 0) {
      return (withdrawalStart, _numWithdrawals * $maxSubsidyPerWithdrawal);
    }
    uint256 refundStart = $refundSubsidyStartPriceWei;
    if (_numWithdrawals == 0) {
      return (refundStart, _numRefunds * $maxSubsidyPerRefund);
    }

    // If one operation type in the batch has a start gas price above the current gas price, the entire batch is 
    // not subsidized. We do not average out the difference with the other operation type.
    if (withdrawalStart >= _gasPrice || refundStart >= _gasPrice) {
      return (type(uint256).max, 0);
    }

    startPriceWei =
      Math.ceilDiv(_withdrawalGas * withdrawalStart + _refundGas * refundStart, _withdrawalGas + _refundGas);
    maxSubsidy = _numWithdrawals * $maxSubsidyPerWithdrawal + _numRefunds * $maxSubsidyPerRefund;
  }

  /// @notice Quote the subsidy for a batch of prover claims: a flat configured amount per claim.
  function batchProverSubsidy(uint256 _numClaims) external view override returns (uint256) {
    uint256 quoted = _numClaims * $subsidyPerProverClaim;
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == POOL, Errors.WithdrawalSubsidyManager__UnauthorizedPool());
    require(address(_token) == address(TOKEN), Errors.WithdrawalSubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
  }

  /// @notice Token base-units per 1 ETH, priced from the Chainlink ETH/USD feed (token treated as USD-pegged).
  function _tokenWeiPerEth() internal view returns (uint256) {
    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    // Bad reading (negative/stale): set rate to 0.
    if (usdPerEth < 0 || block.timestamp - updatedAt > MAX_PRICE_AGE) {
      return 0;
    }
    return (uint256(usdPerEth) * 10 ** TOKEN_DECIMALS) / 10 ** PRICE_FEED.decimals();
  }

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
