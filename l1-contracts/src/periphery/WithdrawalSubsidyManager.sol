// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IWithdrawalSubsidyManager} from "./interfaces/IWithdrawalSubsidyManager.sol";
import {IWithdrawalSubsidy} from "./interfaces/IWithdrawalSubsidy.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {Errors} from "@periphery/Errors.sol";

contract WithdrawalSubsidyManager is IWithdrawalSubsidyManager, IWithdrawalSubsidy, Ownable {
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

  uint8 internal constant MAX_FEED_DECIMALS = 77;

  uint256 public constant MAX_PRIORITY_FEE_WEI = 0.1 gwei;

  uint256 public constant TX_OVERHEAD_GAS = 58_000;
  uint256 public constant WITHDRAWAL_OP_BASE_GAS = 6000;
  uint256 public constant REFUND_OP_BASE_GAS = 110_000;

  uint256 public constant PER_PATH_STEP_GAS = 512;
  uint256 public constant PLAIN_WITHDRAWAL_GAS = 60_000;

  uint256 public $withdrawalSubsidyStartPriceWei;
  uint256 public $refundSubsidyStartPriceWei;
  uint256 public $maxSubsidyPerWithdrawal;
  uint256 public $maxSubsidyPerRefund;
  uint256 public $subsidyPerProverClaim;

  constructor(address _owner, address _portal, address _executor, AggregatorV3Interface _priceFeed) Ownable(_owner) {
    require(_portal.code.length > 0, Errors.WithdrawalSubsidyManager__InvalidPortal());
    require(_executor.code.length > 0, Errors.WithdrawalSubsidyManager__InvalidExecutor());
    require(address(_priceFeed).code.length > 0, Errors.WithdrawalSubsidyManager__FeedWithoutCode());
    IOxidePortal portal = IOxidePortal(_portal);
    IERC20 token = portal.UNDERLYING();
    PlainWithdrawalExecutor executor = PlainWithdrawalExecutor(_executor);
    require(executor.PORTAL() == _portal, Errors.WithdrawalSubsidyManager__WrongExecutorPortal());
    require(address(executor.ASSET()) == address(token), Errors.WithdrawalSubsidyManager__WrongExecutorAsset());
    PORTAL = _portal;
    EXECUTOR = _executor;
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
    if (IOxidePortal(PORTAL).$frozen()) {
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

  function batchProverSubsidy(uint256 _numClaims) external view override returns (uint256) {
    uint256 quoted = _numClaims * $subsidyPerProverClaim;
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == PORTAL, Errors.WithdrawalSubsidyManager__UnauthorizedPortal());
    require(address(_token) == address(TOKEN), Errors.WithdrawalSubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
  }

  function payWithdrawalSubsidy(address _tipRecipient) external override returns (uint256 subsidy) {
    require(msg.sender == EXECUTOR, Errors.WithdrawalSubsidyManager__UnauthorizedExecutor());
    if (IOxidePortal(PORTAL).$frozen() || block.basefee <= $withdrawalSubsidyStartPriceWei) {
      return 0;
    }
    uint256 quoted =
      Math.mulDiv(PLAIN_WITHDRAWAL_GAS * (block.basefee - $withdrawalSubsidyStartPriceWei), _tokenWeiPerEth(), 1e18);
    subsidy = Math.min(quoted, $maxSubsidyPerWithdrawal);
    subsidy = Math.min(TOKEN.balanceOf(address(this)), subsidy);
    if (subsidy > 0) {
      TOKEN.safeTransfer(_tipRecipient, subsidy);
    }
  }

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

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
