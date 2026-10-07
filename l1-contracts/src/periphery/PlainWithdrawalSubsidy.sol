// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {Address} from "@oz/utils/Address.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IOperationExecutor} from "./interfaces/IOperationExecutor.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {EthUsdMinOutLib} from "./EthUsdMinOutLib.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {Errors} from "@periphery/Errors.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

contract PlainWithdrawalSubsidy is Ownable, ReentrancyGuardTransient {
  using SafeERC20 for IERC20;

  struct FlowPricing {
    uint256 startPriceWei;
    uint256 maxSubsidy;
  }

  struct Meter {
    uint256 startGas;
    uint256 frameGas;
    bool relayerTransaction;
    bool executorStartedEmpty;
    bool exitExecutorStartedEmpty;
    uint256 executorHeadGas;
    uint256 calldataGas;
  }

  address public immutable PORTAL;
  address public immutable EXECUTOR;
  uint256 public immutable EXECUTOR_FEE;
  bytes32 public immutable OPERATION_EXECUTOR_CODEHASH;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;

  AggregatorV3Interface public immutable PRICE_FEED;
  uint256 internal constant MAX_PRICE_AGE = EthUsdMinOutLib.MAX_PRICE_AGE;

  uint8 public constant FEED_DECIMALS = 8;

  uint256 public constant WITHDRAWAL_GAS_CEILING = 300_000;
  uint256 public constant FROZEN_NOTES_REFUND_GAS_CEILING = 2_800_000;
  uint256 public constant FROZEN_DEPOSITS_REFUND_GAS_CEILING = 2_450_000;
  uint256 public constant UNPROCESSED_DEPOSIT_REFUND_GAS_CEILING = 2_500_000;

  uint256 public constant TX_INTRINSIC_GAS = 21_000;
  uint256 public constant EXIT_PATH_GAS = 29_400;
  uint256 public constant FRESH_BALANCE_GAS = 17_100;

  uint256 public constant RESTORED_ZERO_SLOT_REFUND = 19_900;
  uint256 public constant RESTORED_SLOT_REFUND = 2800;

  mapping(IExecutor.Flow flow => FlowPricing pricing) public $flowPricing;
  mapping(address executor => bool accepted) public $extraOperationExecutors;

  address internal transient $relayExecutor;
  IExecutor.Flow internal transient $relayFlow;
  bool internal transient $relayRecorded;

  event ExtraOperationExecutorSet(address indexed executor, bool accepted);

  constructor(
    address _owner,
    IERC20 _token,
    address _portal,
    address _executor,
    uint256 _executorFee,
    bytes32 _operationExecutorCodeHash,
    AggregatorV3Interface _priceFeed
  ) Ownable(_owner) {
    require(address(_priceFeed).code.length > 0, Errors.PlainWithdrawalSubsidy__FeedWithoutCode());
    // solhint-disable oxide/no-comments
    // The subsidy expects a Chainlink ETH/USD feed, which has 8 decimals.
    // solhint-enable oxide/no-comments
    uint8 feedDecimals = _priceFeed.decimals();
    require(feedDecimals == FEED_DECIMALS, Errors.PlainWithdrawalSubsidy__UnexpectedFeedDecimals(feedDecimals));
    require(_executor != address(0), Errors.PlainWithdrawalSubsidy__ZeroExecutor());
    PORTAL = _portal;
    EXECUTOR = _executor;
    EXECUTOR_FEE = _executorFee;
    OPERATION_EXECUTOR_CODEHASH = _operationExecutorCodeHash;
    TOKEN = _token;
    TOKEN_DECIMALS = IERC20Metadata(address(_token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  function setFlowPricing(IExecutor.Flow _flow, FlowPricing calldata _pricing) external onlyOwner {
    $flowPricing[_flow] = _pricing;
  }

  function setExtraOperationExecutor(address _executor, bool _accepted) external onlyOwner {
    $extraOperationExecutors[_executor] = _accepted;
    emit ExtraOperationExecutorSet(_executor, _accepted);
  }

  function withdraw(IOxidePortal.WithdrawArgs calldata _args) external nonReentrant returns (uint256 subsidy) {
    subsidy = _relay(gasleft(), IExecutor.Flow.Withdrawal, _movesValue(_args.content));
  }

  function refundFrozenNotes(IOxidePortal.RefundFrozenNotesArgs calldata)
    external
    nonReentrant
    returns (uint256 subsidy)
  {
    subsidy = _relay(gasleft(), IExecutor.Flow.FrozenNotesRefund, true);
  }

  function refundFrozenDeposits(IOxidePortal.RefundFrozenDepositsArgs calldata)
    external
    nonReentrant
    returns (uint256 subsidy)
  {
    subsidy = _relay(gasleft(), IExecutor.Flow.FrozenDepositsRefund, true);
  }

  function refundUnprocessedDeposit(IOxidePortal.RefundUnprocessedDepositArgs calldata)
    external
    nonReentrant
    returns (uint256 subsidy)
  {
    subsidy = _relay(gasleft(), IExecutor.Flow.UnprocessedDepositRefund, true);
  }

  function paySubsidy(IExecutor.Flow _flow, address _tipRecipient) external returns (uint256) {
    require(msg.sender == EXECUTOR, Errors.PlainWithdrawalSubsidy__UnauthorizedExecutor());
    require(_tipRecipient != address(0), Errors.PlainWithdrawalSubsidy__ZeroTipRecipient());
    if (_tipRecipient == $relayExecutor && _flow == $relayFlow) {
      $relayRecorded = true;
    }
    return 0;
  }

  function quoteSubsidy(IExecutor.Flow _flow, uint256 _gas) public view returns (uint256) {
    FlowPricing memory pricing = $flowPricing[_flow];
    uint256 gasPrice = _cappedGasPrice();
    if (gasPrice <= pricing.startPriceWei) {
      return 0;
    }
    return _quote(pricing, gasPrice, _gas, _tokenWeiPerEth());
  }

  function exitGasCeiling(IExecutor.Flow _flow) public pure returns (uint256) {
    if (_flow == IExecutor.Flow.Withdrawal) {
      return WITHDRAWAL_GAS_CEILING;
    }
    if (_flow == IExecutor.Flow.FrozenNotesRefund) {
      return FROZEN_NOTES_REFUND_GAS_CEILING;
    }
    if (_flow == IExecutor.Flow.FrozenDepositsRefund) {
      return FROZEN_DEPOSITS_REFUND_GAS_CEILING;
    }
    return UNPROCESSED_DEPOSIT_REFUND_GAS_CEILING;
  }

  function _relay(uint256 _startGas, IExecutor.Flow _flow, bool _exitMovesValue) internal returns (uint256 subsidy) {
    Meter memory meter = _openMeter(_startGas);
    if (meter.relayerTransaction && _exitMovesValue) {
      $relayExecutor = msg.sender;
      $relayFlow = _flow;
    }
    Address.functionCall(PORTAL, msg.data);
    bool recorded = $relayRecorded;
    $relayExecutor = address(0);
    $relayRecorded = false;
    if (!recorded) {
      return 0;
    }

    FlowPricing memory pricing = $flowPricing[_flow];
    uint256 gasPrice = _cappedGasPrice();
    if (gasPrice <= pricing.startPriceWei) {
      return 0;
    }
    uint256 tokenWeiPerEth = _tokenWeiPerEth();
    meter.frameGas = meter.startGas - gasleft();
    subsidy = _quote(pricing, gasPrice, _pricedGas(_flow, meter), tokenWeiPerEth);
    if (subsidy > 0) {
      TOKEN.safeTransfer(msg.sender, subsidy);
    }
  }

  function _movesValue(IOxidePortal.WithdrawContent calldata _content) internal view returns (bool) {
    return _content.proverTip < _content.amount && _content.amount - _content.proverTip > EXECUTOR_FEE;
  }

  function _openMeter(uint256 _startGas) internal view returns (Meter memory meter) {
    meter.startGas = _startGas;
    if (msg.sender.codehash != OPERATION_EXECUTOR_CODEHASH && !$extraOperationExecutors[msg.sender]) {
      return meter;
    }
    IOperationExecutor.ExecutionContext memory context = IOperationExecutor(msg.sender).executionContext();
    if (!context.direct || address(context.payoutToken) != address(TOKEN)) {
      return meter;
    }
    meter.relayerTransaction = true;
    meter.executorStartedEmpty = context.startedEmpty;
    meter.executorHeadGas = context.headGas;
    meter.calldataGas = _calldataGas();
    meter.exitExecutorStartedEmpty = TOKEN.balanceOf(EXECUTOR) == 0;
  }

  function _pricedGas(IExecutor.Flow _flow, Meter memory _meter) internal view returns (uint256) {
    uint256 ceiling = exitGasCeiling(_flow);
    uint256 gross = _meter.frameGas + TX_INTRINSIC_GAS + _meter.calldataGas + _meter.executorHeadGas + EXIT_PATH_GAS;
    if (TOKEN.balanceOf(tx.origin) == 0) {
      gross += FRESH_BALANCE_GAS;
      ceiling += FRESH_BALANCE_GAS;
    }
    uint256 refund = (_meter.executorStartedEmpty ? RESTORED_ZERO_SLOT_REFUND : RESTORED_SLOT_REFUND)
      + (_meter.exitExecutorStartedEmpty ? RESTORED_ZERO_SLOT_REFUND : RESTORED_SLOT_REFUND);
    refund = Math.min(refund, gross / 5);
    return Math.min(gross - refund, ceiling);
  }

  function _quote(FlowPricing memory _pricing, uint256 _gasPrice, uint256 _gas, uint256 _tokenPerEth)
    internal
    view
    returns (uint256)
  {
    uint256 quoted = Math.mulDiv(_gas * (_gasPrice - _pricing.startPriceWei), _tokenPerEth, 1e18);
    quoted = Math.min(quoted, _pricing.maxSubsidy);
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  function _cappedGasPrice() internal view returns (uint256) {
    return Math.min(tx.gasprice, block.basefee + OxideConstants.MAX_PRIORITY_FEE_WEI);
  }

  function _calldataGas() internal pure returns (uint256) {
    uint256 size = msg.data.length;
    uint256 nonZero;
    assembly ("memory-safe") {
      let lowBits := 0x0101010101010101010101010101010101010101010101010101010101010101
      for { let offset := 0 } lt(offset, size) { offset := add(offset, 32) } {
        let word := calldataload(offset)
        word := or(word, shr(4, word))
        word := or(word, shr(2, word))
        word := or(word, shr(1, word))
        nonZero := add(nonZero, shr(248, mul(and(word, lowBits), lowBits)))
      }
    }
    return nonZero * 16 + (size - nonZero) * 4;
  }

  function _tokenWeiPerEth() internal view returns (uint256) {
    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    if (usdPerEth < 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_PRICE_AGE) {
      return 0;
    }
    return Math.mulDiv(uint256(usdPerEth), 10 ** TOKEN_DECIMALS, 10 ** FEED_DECIMALS);
  }

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
