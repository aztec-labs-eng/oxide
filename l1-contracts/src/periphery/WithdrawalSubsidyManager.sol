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

/// @notice Subsidy manager exists to soften the gas cost of withdrawal processing and is incentivizing early epoch
/// proofs.
///
/// @dev The subsidy computes gas cost of submitting, and then computes how much to subsidize based on the min tip of
///      0.1 USD - it tries to keep relaying profitable even at gas prices above this threshold. Then we take this
///      value and we cap it to a per-operation configured maxima.
contract WithdrawalSubsidyManager is IWithdrawalSubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  struct Pricing {
    // At which gas price the subsidy starts kicking in
    uint256 withdrawalSubsidyStartPriceWei;
    uint256 proverClaimSubsidyStartPriceWei;
    uint256 refundSubsidyStartPriceWei;
    // Max subsidy per op type
    uint256 maxSubsidyPerWithdrawal;
    uint256 maxSubsidyPerProverClaim;
    uint256 maxSubsidyPerRefund;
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
  // Calldata gas of one prover-claim operation, without its Merkle path (priced separately).
  uint256 public constant PROVER_CLAIM_OP_BASE_GAS = 6000;
  // Calldata gas of one refund operation (a refund carries a ~7.8KB Honk proof in calldata).
  uint256 public constant REFUND_OP_BASE_GAS = 110_000;

  // Calldata gas of one step of an operation's Merkle path.
  uint256 public constant PER_PATH_STEP_GAS = 512;

  uint256 public $withdrawalSubsidyStartPriceWei;
  uint256 public $proverClaimSubsidyStartPriceWei;
  uint256 public $refundSubsidyStartPriceWei;
  uint256 public $maxSubsidyPerWithdrawal;
  uint256 public $maxSubsidyPerProverClaim;
  uint256 public $maxSubsidyPerRefund;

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
    $proverClaimSubsidyStartPriceWei = _p.proverClaimSubsidyStartPriceWei;
    $refundSubsidyStartPriceWei = _p.refundSubsidyStartPriceWei;
    $maxSubsidyPerWithdrawal = _p.maxSubsidyPerWithdrawal;
    $maxSubsidyPerProverClaim = _p.maxSubsidyPerProverClaim;
    $maxSubsidyPerRefund = _p.maxSubsidyPerRefund;
  }

  function batchWithdrawalSubsidy(
    address _portal,
    uint256 _numNonRevertedOperations,
    uint256 _totalPathLength,
    uint256 _measuredGasUsed
  ) external view override returns (uint256) {
    uint256 startPriceWei;
    uint256 maxSubsidyPerOperation;
    uint256 perOpBaseGas;
    if (ITippedPortal(PORTAL).$frozen()) {
      // Here can be plain withdrawals that got into the Outbox before the rollup got frozen and they will be priced
      // as refunds - this is a farm vector but we don't care as there shouldn't be many of these withdrawals and
      // threading that info here individually would clutter it all.
      (startPriceWei, maxSubsidyPerOperation, perOpBaseGas) =
        ($refundSubsidyStartPriceWei, $maxSubsidyPerRefund, REFUND_OP_BASE_GAS);
    } else {
      (startPriceWei, maxSubsidyPerOperation, perOpBaseGas) =
        ($withdrawalSubsidyStartPriceWei, $maxSubsidyPerWithdrawal, WITHDRAWAL_OP_BASE_GAS);
    }
    return _quoteBatch(
      _portal,
      startPriceWei,
      maxSubsidyPerOperation,
      perOpBaseGas,
      _numNonRevertedOperations,
      _totalPathLength,
      _measuredGasUsed
    );
  }

  // Note: Using the same subsidy model for prover subsidy as well as for withdrawals and refunds doesn't make sense
  // because:
  // 1. Prover should be able to just wait for convenient gas prices when claiming rewards,
  // 2. the subsidy model is based on claim costs and it does not consider actual proving.
  //
  // I think we should just ignore modeling of the claim costs due to 1. and have the relayer wait for the convenient
  // network conditions. Then instead we should model the early proof submission cost. There is not time to do this
  // for v1 so this is staying a TODO.
  function batchProverSubsidy(
    address _portal,
    uint256 _numNonRevertedOperations,
    uint256 _totalPathLength,
    uint256 _measuredGasUsed
  ) external view override returns (uint256) {
    return _quoteBatch(
      _portal,
      $proverClaimSubsidyStartPriceWei,
      $maxSubsidyPerProverClaim,
      PROVER_CLAIM_OP_BASE_GAS,
      _numNonRevertedOperations,
      _totalPathLength,
      _measuredGasUsed
    );
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == POOL, Errors.WithdrawalSubsidyManager__UnauthorizedPool());
    require(address(_token) == address(TOKEN), Errors.WithdrawalSubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
  }

  /// @dev The quote pays the modeled gas of the batch and the subsidy kicks in at a gas price at which the minimum tip
  /// of 0.1 USD no longer covers the gas cost. Anything above that minimum tip is relayer profit.
  function _quoteBatch(
    address _portal,
    uint256 _startPriceWei,
    uint256 _maxSubsidyPerOperation,
    uint256 _perOpBaseGas,
    uint256 _numOperations,
    uint256 _totalPathLength,
    uint256 _measuredGasUsed
  ) internal view returns (uint256) {
    require(_portal == PORTAL, Errors.WithdrawalSubsidyManager__WrongPortal());
    if (_numOperations == 0) {
      return 0;
    }

    uint256 gasPrice = Math.min(tx.gasprice, block.basefee + MAX_PRIORITY_FEE_WEI);
    // Below the start price the 0.1 USD min tip covers the cost, so the quote is zero. That zero is computed with a
    // branchless `max` instead of an early return, which keeps the quote's own gas cost the same at every gas price.
    // `eth_estimateGas` runs the call with `tx.gasprice == 0`, so a cheap sub-threshold branch would hand the caller
    // a gas limit that does not cover the feed reads below, and the real transaction would run out of gas.
    uint256 excessPriceWei = Math.max(gasPrice, _startPriceWei) - _startPriceWei;

    uint256 totalGas =
      _measuredGasUsed + TX_OVERHEAD_GAS + _numOperations * _perOpBaseGas + PER_PATH_STEP_GAS * _totalPathLength;

    // A bad feed reading prices the rate at zero, which zeroes the quote rather than reverting the batch.
    uint256 quoted = Math.mulDiv(totalGas * excessPriceWei, _tokenWeiPerEth(), 1e18);
    quoted = Math.min(quoted, _numOperations * _maxSubsidyPerOperation);
    if (TOKEN.balanceOf(address(this)) < quoted) {
      return 0;
    }
    return quoted;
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
