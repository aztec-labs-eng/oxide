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

/// @notice Subsidizes eligible withdrawal and refund processors from a capped token reserve.
contract WithdrawalSubsidyManager is IWithdrawalSubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  struct Pricing {
    uint256 withdrawalSubsidyStartPriceWei;
    uint256 refundSubsidyStartPriceWei;
    uint256 maxSubsidyPerWithdrawal;
    uint256 maxSubsidyPerRefund;
    uint256 subsidyPerProverClaim;
  }

  address public immutable PORTAL;
  address public immutable EXECUTOR;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;
  AggregatorV3Interface public immutable PRICE_FEED;

  uint256 internal constant MAX_PRICE_AGE = 1 hours;
  uint256 public constant MAX_PRIORITY_FEE_WEI = 0.1 gwei;
  uint256 public constant TX_OVERHEAD_GAS = 58_000;
  uint256 public constant WITHDRAWAL_OP_BASE_GAS = 6000;
  uint256 public constant REFUND_OP_BASE_GAS = 110_000;
  uint256 public constant PER_PATH_STEP_GAS = 512;

  uint256 public $withdrawalSubsidyStartPriceWei;
  uint256 public $refundSubsidyStartPriceWei;
  uint256 public $maxSubsidyPerWithdrawal;
  uint256 public $maxSubsidyPerRefund;
  uint256 public $subsidyPerProverClaim;

  constructor(address _owner, address _portal, address _executor, AggregatorV3Interface _priceFeed) Ownable(_owner) {
    require(address(_priceFeed).code.length > 0, Errors.WithdrawalSubsidyManager__FeedWithoutCode());
    ITippedPortal portal = ITippedPortal(_portal);
    PORTAL = _portal;
    EXECUTOR = _executor;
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

  function withdrawalSubsidy(Context calldata _context) public view override returns (uint256) {
    (uint256 startPriceWei, uint256 maxSubsidy, uint256 operationBaseGas) = _pricing(_context.operation);
    uint256 gasPrice = Math.min(tx.gasprice, block.basefee + MAX_PRIORITY_FEE_WEI);
    if (gasPrice <= startPriceWei) {
      return 0;
    }

    uint256 totalGas =
      _context.measuredGasUsed + TX_OVERHEAD_GAS + operationBaseGas + PER_PATH_STEP_GAS * _context.pathLength;
    uint256 quoted = Math.mulDiv(totalGas * (gasPrice - startPriceWei), _tokenWeiPerEth(), 1e18);
    return Math.min(TOKEN.balanceOf(address(this)), Math.min(quoted, maxSubsidy));
  }

  function claimWithdrawalSubsidy(Context calldata _context) external override returns (uint256 subsidy) {
    require(msg.sender == EXECUTOR, Errors.WithdrawalSubsidyManager__UnauthorizedExecutor());
    subsidy = withdrawalSubsidy(_context);
    if (subsidy > 0) {
      TOKEN.safeTransfer(msg.sender, subsidy);
    }
  }

  /// @notice Quotes a flat configured subsidy for each prover claim in a batch.
  function batchProverSubsidy(uint256 _numClaims) external view override returns (uint256) {
    uint256 quoted = _numClaims * $subsidyPerProverClaim;
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  function _pricing(Operation _operation)
    internal
    view
    returns (uint256 startPriceWei, uint256 maxSubsidy, uint256 operationBaseGas)
  {
    if (_operation == Operation.Withdrawal) {
      return ($withdrawalSubsidyStartPriceWei, $maxSubsidyPerWithdrawal, WITHDRAWAL_OP_BASE_GAS);
    }
    return ($refundSubsidyStartPriceWei, $maxSubsidyPerRefund, REFUND_OP_BASE_GAS);
  }

  function _tokenWeiPerEth() internal view returns (uint256) {
    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    if (usdPerEth < 0 || block.timestamp - updatedAt > MAX_PRICE_AGE) {
      return 0;
    }
    return (uint256(usdPerEth) * 10 ** TOKEN_DECIMALS) / 10 ** PRICE_FEED.decimals();
  }

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
