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

  // solhint-disable oxide/no-comments
  // The meter adds the gas that gasleft() in this frame does not see: the intrinsic and calldata gas, the executor
  // gas before and after this call, and the storage refunds. The gas after this call and the refunds are constants
  // that match only the tx shape that _relay subsidizes.
  // solhint-enable oxide/no-comments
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

  constructor(
    address _owner,
    IERC20 _token,
    address _portal,
    address _executor,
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
    OPERATION_EXECUTOR_CODEHASH = _operationExecutorCodeHash;
    TOKEN = _token;
    TOKEN_DECIMALS = IERC20Metadata(address(_token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  function setFlowPricing(IExecutor.Flow _flow, FlowPricing calldata _pricing) external onlyOwner {
    $flowPricing[_flow] = _pricing;
  }

  function withdraw(IOxidePortal.WithdrawArgs calldata _args) external nonReentrant returns (uint256 subsidy) {
    subsidy = _relay(gasleft(), IExecutor.Flow.Withdrawal, _args.content.executor, _args.relayerPayload);
  }

  function refundFrozenNotes(IOxidePortal.RefundFrozenNotesArgs calldata _args)
    external
    nonReentrant
    returns (uint256 subsidy)
  {
    subsidy = _relay(gasleft(), IExecutor.Flow.FrozenNotesRefund, _args.executor, _args.relayerPayload);
  }

  function refundFrozenDeposits(IOxidePortal.RefundFrozenDepositsArgs calldata _args)
    external
    nonReentrant
    returns (uint256 subsidy)
  {
    subsidy = _relay(gasleft(), IExecutor.Flow.FrozenDepositsRefund, _args.executor, _args.relayerPayload);
  }

  function refundUnprocessedDeposit(IOxidePortal.RefundUnprocessedDepositArgs calldata _args)
    external
    nonReentrant
    returns (uint256 subsidy)
  {
    subsidy = _relay(gasleft(), IExecutor.Flow.UnprocessedDepositRefund, _args.executor, _args.relayerPayload);
  }

  function quoteSubsidy(IExecutor.Flow _flow, uint256 _gas) public view returns (uint256) {
    FlowPricing memory pricing = $flowPricing[_flow];
    uint256 gasPrice = _cappedGasPrice();
    if (gasPrice <= pricing.startPriceWei) {
      return 0;
    }
    return _quote(pricing, gasPrice, _gas, _tokenWeiPerEth());
  }

  // solhint-disable oxide/no-comments
  // The ceilings stop a relayer from padding calldata to drain the pot. A calldata length check costs more gas so we
  // just cap the reimbursed gas instead.
  //
  // This doesn't open a farm vector because we measure the gas precisely and we reimburse only that precise value.
  // This just caps the damage a relayer is able to inflict on the subsidy by padding calldata.
  // solhint-enable oxide/no-comments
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

  function _relay(uint256 _startGas, IExecutor.Flow _flow, address _exitExecutor, bytes calldata _relayerPayload)
    internal
    returns (uint256 subsidy)
  {
    // solhint-disable oxide/no-comments
    // TODO: consider merging OperationExecutor into the subsidy.
    // https://linear.app/aztec-labs/project/relayer-and-subsidies-tech-debt-28433953df9d
    require(
      msg.sender.codehash == OPERATION_EXECUTOR_CODEHASH,
      Errors.PlainWithdrawalSubsidy__NotOperationExecutor(msg.sender)
    );
    // We revert here as executor mismatch would imply a misconfiguration on the client. Hence it's desirable to fail
    // loudly.
    require(_exitExecutor == EXECUTOR, Errors.PlainWithdrawalSubsidy__UnexpectedExecutor(_exitExecutor));
    Meter memory meter = _openMeter(_startGas);
    // The tx is subsidized only when it has the expected shape as constructed by our relayer (EOA calls
    // the OperationExecutor directly, takes the payout in TOKEN and names the OperationExecutor as the tip recipient).
    // solhint-enable oxide/no-comments
    bool subsidized = meter.relayerTransaction && address(bytes20(_relayerPayload)) == msg.sender;
    Address.functionCall(PORTAL, msg.data);
    if (!subsidized) {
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

  function _openMeter(uint256 _startGas) internal view returns (Meter memory meter) {
    meter.startGas = _startGas;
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

  function _quote(FlowPricing memory _pricing, uint256 _gasPrice, uint256 _gasToCover, uint256 _tokenPerEth)
    internal
    view
    returns (uint256)
  {
    uint256 quoted = Math.mulDiv(_gasToCover * (_gasPrice - _pricing.startPriceWei), _tokenPerEth, 1e18);
    quoted = Math.min(quoted, _pricing.maxSubsidy);
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  // solhint-disable-next-line oxide/no-comments
  // We are willing to subsidize priority tip only up to a cap.
  function _cappedGasPrice() internal view returns (uint256) {
    return Math.min(tx.gasprice, block.basefee + OxideConstants.MAX_PRIORITY_FEE_WEI);
  }

  // solhint-disable-next-line oxide/no-comments
  // EIP-2028 gas of msg.data: 16 per non-zero byte, 4 per zero byte; counts 32 bytes per step.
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
