// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {Address} from "@oz/utils/Address.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IWithdrawalSubsidy} from "./interfaces/IWithdrawalSubsidy.sol";
import {IOperationExecutor} from "./interfaces/IOperationExecutor.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {RelayerSubsidyMeter} from "./RelayerSubsidyMeter.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {Errors} from "@periphery/Errors.sol";

contract WithdrawalSubsidy is IWithdrawalSubsidy, RelayerSubsidyMeter, ReentrancyGuardTransient {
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
  IOperationExecutor public immutable OPERATION_EXECUTOR;
  uint256 public immutable FPC_FUNDING_CUT;

  uint256 public constant WITHDRAWAL_GAS_CEILING = 300_000;
  uint256 public constant FROZEN_NOTES_REFUND_GAS_CEILING = 2_800_000;
  uint256 public constant FROZEN_DEPOSIT_REFUND_GAS_CEILING = 2_450_000;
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
    address _portal,
    address _executor,
    IOperationExecutor _operationExecutor,
    AggregatorV3Interface _priceFeed
  ) RelayerSubsidyMeter(_owner, _portal, _priceFeed) {
    require(_executor != address(0), Errors.WithdrawalSubsidy__ZeroExecutor());
    PORTAL = _portal;
    EXECUTOR = _executor;
    OPERATION_EXECUTOR = _operationExecutor;
    FPC_FUNDING_CUT = OxidePortal(_portal).FPC_FUNDING_CUT();
  }

  function _requireFeedWithCode(AggregatorV3Interface _priceFeed) internal view override {
    require(address(_priceFeed).code.length > 0, Errors.WithdrawalSubsidy__FeedWithoutCode());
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

  function refundFrozenDeposit(IOxidePortal.RefundFrozenDepositArgs calldata)
    external
    nonReentrant
    returns (uint256 subsidy)
  {
    subsidy = _relay(gasleft(), IExecutor.Flow.FrozenDepositRefund, true);
  }

  function refundUnprocessedDeposit(IOxidePortal.RefundUnprocessedDepositArgs calldata)
    external
    nonReentrant
    returns (uint256 subsidy)
  {
    subsidy = _relay(gasleft(), IExecutor.Flow.UnprocessedDepositRefund, true);
  }

  function paySubsidy(IExecutor.Flow _flow, address _tipRecipient)
    external
    override(IWithdrawalSubsidy)
    returns (uint256)
  {
    require(msg.sender == EXECUTOR, Errors.WithdrawalSubsidy__UnauthorizedExecutor());
    require(_tipRecipient != address(0), Errors.WithdrawalSubsidy__ZeroTipRecipient());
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
    if (_flow == IExecutor.Flow.FrozenDepositRefund) {
      return FROZEN_DEPOSIT_REFUND_GAS_CEILING;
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
    return _content.proverTip < _content.amount && _content.amount - _content.proverTip > FPC_FUNDING_CUT;
  }

  function _openMeter(uint256 _startGas) internal view returns (Meter memory meter) {
    meter.startGas = _startGas;
    if (msg.sender != address(OPERATION_EXECUTOR) && !$extraOperationExecutors[msg.sender]) {
      return meter;
    }
    RelayerContext memory context = _relayerContext(IOperationExecutor(msg.sender));
    if (!context.relayerTransaction) {
      return meter;
    }
    meter.relayerTransaction = true;
    meter.executorStartedEmpty = context.executorStartedEmpty;
    meter.executorHeadGas = context.executorHeadGas;
    meter.calldataGas = context.calldataGas;
    meter.exitExecutorStartedEmpty = TOKEN.balanceOf(EXECUTOR) == 0;
  }

  function _pricedGas(IExecutor.Flow _flow, Meter memory _meter) internal view returns (uint256) {
    uint256 ceiling = exitGasCeiling(_flow);
    uint256 gross = _meter.frameGas + TX_INTRINSIC_GAS + _meter.calldataGas + _meter.executorHeadGas + EXIT_PATH_GAS;
    if (_relayerHoldsNoToken()) {
      gross += FRESH_BALANCE_GAS;
      ceiling += FRESH_BALANCE_GAS;
    }
    uint256 refund =
      (_meter.executorStartedEmpty ? RESTORED_ZERO_SLOT_REFUND : RESTORED_SLOT_REFUND)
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
}
