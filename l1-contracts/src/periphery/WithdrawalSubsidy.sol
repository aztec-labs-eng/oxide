// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IWithdrawalSubsidy} from "./interfaces/IWithdrawalSubsidy.sol";
import {IOperationExecutor} from "./interfaces/IOperationExecutor.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {Errors} from "@periphery/Errors.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

contract WithdrawalSubsidy is IWithdrawalSubsidy, Ownable {
  using SafeERC20 for IERC20;

  struct FlowPricing {
    uint256 startPriceWei;
    uint256 maxSubsidy;
  }

  address public immutable EXECUTOR;
  IOperationExecutor public immutable OPERATION_EXECUTOR;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;

  AggregatorV3Interface public immutable PRICE_FEED;
  uint256 internal constant MAX_PRICE_AGE = 1 hours;

  uint8 internal constant MAX_FEED_DECIMALS = 77;

  uint256 public constant WITHDRAWAL_TX_GAS = 220_600;
  uint256 public constant FROZEN_NOTES_REFUND_TX_GAS = 2_350_000;
  uint256 public constant FROZEN_DEPOSIT_REFUND_TX_GAS = 2_245_000;
  uint256 public constant UNPROCESSED_DEPOSIT_REFUND_TX_GAS = 2_270_000;

  mapping(IExecutor.Flow flow => FlowPricing pricing) public $flowPricing;

  bool internal transient $withdrawalClaimed;

  constructor(
    address _owner,
    address _portal,
    address _executor,
    IOperationExecutor _operationExecutor,
    AggregatorV3Interface _priceFeed
  ) Ownable(_owner) {
    require(address(_priceFeed).code.length > 0, Errors.WithdrawalSubsidy__FeedWithoutCode());
    require(_executor != address(0), Errors.WithdrawalSubsidy__ZeroExecutor());
    EXECUTOR = _executor;
    OPERATION_EXECUTOR = _operationExecutor;
    IERC20 token = IOxidePortal(_portal).UNDERLYING();
    TOKEN = token;
    TOKEN_DECIMALS = IERC20Metadata(address(token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  function setFlowPricing(IExecutor.Flow _flow, FlowPricing calldata _pricing) external onlyOwner {
    $flowPricing[_flow] = _pricing;
  }

  function paySubsidy(IExecutor.Flow _flow, address _tipRecipient)
    external
    override(IWithdrawalSubsidy)
    returns (uint256 subsidy)
  {
    require(msg.sender == EXECUTOR, Errors.WithdrawalSubsidy__UnauthorizedExecutor());
    require(_tipRecipient != address(0), Errors.WithdrawalSubsidy__ZeroTipRecipient());

    FlowPricing memory pricing = $flowPricing[_flow];
    uint256 gasPrice = Math.min(tx.gasprice, block.basefee + OxideConstants.MAX_PRIORITY_FEE_WEI);
    if (gasPrice <= pricing.startPriceWei) {
      return 0;
    }
    uint256 startGas = gasleft();
    if (_flow == IExecutor.Flow.Withdrawal && !_claimRelayerWithdrawal(_tipRecipient)) {
      return 0;
    }

    subsidy = _quote(_flow, pricing, gasPrice, startGas);
    if (subsidy > 0) {
      TOKEN.safeTransfer(_tipRecipient, subsidy);
    }
  }

  function quoteSubsidy(IExecutor.Flow _flow) public view returns (uint256) {
    FlowPricing memory pricing = $flowPricing[_flow];
    uint256 gasPrice = Math.min(tx.gasprice, block.basefee + OxideConstants.MAX_PRIORITY_FEE_WEI);
    if (gasPrice <= pricing.startPriceWei) {
      return 0;
    }
    return _quote(_flow, pricing, gasPrice, gasleft());
  }

  function _claimRelayerWithdrawal(address _tipRecipient) internal returns (bool) {
    if (_tipRecipient != address(OPERATION_EXECUTOR) || $withdrawalClaimed) {
      return false;
    }
    IOperationExecutor.ExecutionContext memory context = OPERATION_EXECUTOR.executionContext();
    if (!context.direct || address(context.payoutToken) != address(TOKEN)) {
      return false;
    }
    $withdrawalClaimed = true;
    return true;
  }

  function _quote(IExecutor.Flow _flow, FlowPricing memory _flowPricing, uint256 _gasPrice, uint256 _startGas)
    internal
    view
    returns (uint256)
  {
    uint256 tokenWeiPerEth = _tokenWeiPerEth();
    uint256 pricedGas = modeledTxGas(_flow) + _startGas - gasleft();
    uint256 quoted = Math.mulDiv(pricedGas * (_gasPrice - _flowPricing.startPriceWei), tokenWeiPerEth, 1e18);
    quoted = Math.min(quoted, _flowPricing.maxSubsidy);
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  function modeledTxGas(IExecutor.Flow _flow) public pure returns (uint256) {
    if (_flow == IExecutor.Flow.Withdrawal) {
      return WITHDRAWAL_TX_GAS;
    }
    if (_flow == IExecutor.Flow.FrozenNotesRefund) {
      return FROZEN_NOTES_REFUND_TX_GAS;
    }
    if (_flow == IExecutor.Flow.FrozenDepositRefund) {
      return FROZEN_DEPOSIT_REFUND_TX_GAS;
    }
    return UNPROCESSED_DEPOSIT_REFUND_TX_GAS;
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
