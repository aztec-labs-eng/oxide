// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {Address} from "@oz/utils/Address.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IOperationExecutor} from "@periphery/interfaces/IOperationExecutor.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {USDStablecoinSubsidyBase} from "@periphery/USDStablecoinSubsidyBase.sol";
import {Caps} from "@core/Caps.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {Errors} from "@periphery/Errors.sol";

contract MigrationSubsidy is USDStablecoinSubsidyBase, ReentrancyGuardTransient {
  using SafeERC20 for IERC20;

  // solhint-disable oxide/no-comments
  // `targetRelayerProfit` is the relayer's whole profit. This subsidy expects to pay the relayer in full for the gas
  // of the transaction, so unlike PlainWithdrawalSubsidy, which leaves the profit to the wallet's tip and prices only
  // gas above a start price, this subsidy adds a fixed profit to each payment.
  // solhint-enable oxide/no-comments
  struct Config {
    uint128 targetRelayerProfit;
    uint128 maxSubsidyPerOperation;
    uint128 minMigratedAmount;
  }

  struct Meter {
    uint256 startGas;
    uint256 frameGas;
    bool relayerTransaction;
    bool operationExecutorStartedEmpty;
    uint256 operationExecutorStartBalance;
    bool operationExecutorCredited;
    bool migrationExecutorStartedEmpty;
    uint256 destinationCachedAvailable;
    bool destinationCapsCleared;
    uint256 executorHeadGas;
    uint256 calldataGas;
  }

  address public immutable SOURCE_PORTAL;
  address public immutable DESTINATION_PORTAL;
  address public immutable EXECUTOR;
  bytes32 public immutable OPERATION_EXECUTOR_CODEHASH;
  IERC20 public immutable ASSET;

  uint256 public constant WITHDRAWAL_GAS_CEILING = 427_000;
  uint256 public constant FROZEN_NOTES_REFUND_GAS_CEILING = 3_110_000;
  uint256 public constant FROZEN_DEPOSITS_REFUND_GAS_CEILING = 2_760_000;
  uint256 public constant UNPROCESSED_DEPOSIT_REFUND_GAS_CEILING = 2_830_000;

  uint256 public constant TX_INTRINSIC_GAS = 21_000;
  uint256 public constant EXIT_PATH_GAS = 31_700;
  uint256 public constant FRESH_BALANCE_GAS = 17_100;

  uint256 public constant RESTORED_ZERO_SLOT_REFUND = 19_900;
  uint256 public constant RESTORED_SLOT_REFUND = 2800;
  uint256 public constant CLEARED_SLOT_REFUND = 4800;

  Config public $config;

  address internal transient $relayExecutor;
  bool internal transient $recorded;
  IExecutor.Flow internal transient $recordedFlow;

  event ConfigSet(uint128 targetRelayerProfit, uint128 maxSubsidyPerOperation, uint128 minMigratedAmount);

  constructor(
    address _owner,
    IERC20 _token,
    address _sourcePortal,
    address _destinationPortal,
    address _executor,
    bytes32 _operationExecutorCodeHash,
    AggregatorV3Interface _priceFeed
  ) USDStablecoinSubsidyBase(_owner, _token, _priceFeed) {
    require(_executor != address(0), Errors.MigrationSubsidy__ZeroExecutor());
    SOURCE_PORTAL = _sourcePortal;
    DESTINATION_PORTAL = _destinationPortal;
    EXECUTOR = _executor;
    OPERATION_EXECUTOR_CODEHASH = _operationExecutorCodeHash;
    ASSET = IOxidePortal(_sourcePortal).UNDERLYING();
  }

  function setConfig(uint128 _targetRelayerProfit, uint128 _maxSubsidyPerOperation, uint128 _minMigratedAmount)
    external
    onlyOwner
  {
    $config = Config({
      targetRelayerProfit: _targetRelayerProfit,
      maxSubsidyPerOperation: _maxSubsidyPerOperation,
      minMigratedAmount: _minMigratedAmount
    });
    emit ConfigSet(_targetRelayerProfit, _maxSubsidyPerOperation, _minMigratedAmount);
  }

  fallback(bytes calldata) external nonReentrant returns (bytes memory) {
    uint256 startGas = gasleft();
    require(
      msg.sender.codehash == OPERATION_EXECUTOR_CODEHASH, Errors.MigrationSubsidy__NotOperationExecutor(msg.sender)
    );
    Meter memory meter = _openMeter(startGas);
    if (meter.relayerTransaction) {
      $relayExecutor = msg.sender;
    }
    Address.functionCall(SOURCE_PORTAL, msg.data);
    bool recorded = $recorded;
    IExecutor.Flow flow = $recordedFlow;
    $relayExecutor = address(0);
    $recorded = false;
    if (!recorded) {
      return abi.encode(uint256(0));
    }

    uint256 tokenWeiPerEth = _tokenWeiPerEth();
    meter.operationExecutorCredited = TOKEN.balanceOf(msg.sender) != meter.operationExecutorStartBalance;
    meter.destinationCapsCleared =
      meter.destinationCachedAvailable != 0 && Caps(DESTINATION_PORTAL).$cachedAvailable() == 0;
    meter.frameGas = meter.startGas - gasleft();
    uint256 subsidy = _quoteSubsidy(_pricedGas(flow, meter), tokenWeiPerEth);
    if (subsidy > 0) {
      TOKEN.safeTransfer(msg.sender, subsidy);
    }
    return abi.encode(subsidy);
  }

  // solhint-disable oxide/no-comments
  // This contract forwards the relayer's calldata to the old portal without reading it, so it cannot tell on its own
  // whether the call migrated anything, which flow ran, or how much moved. `recordMigration` is how the executor
  // reports them back.
  // solhint-enable oxide/no-comments
  function recordMigration(IExecutor.Flow _flow, uint256 _migrated) external {
    require(msg.sender == EXECUTOR, Errors.MigrationSubsidy__UnauthorizedExecutor());
    if ($relayExecutor != address(0) && _migrated >= $config.minMigratedAmount) {
      $recorded = true;
      $recordedFlow = _flow;
    }
  }

  function migrationGasCeiling(IExecutor.Flow _flow) public pure returns (uint256) {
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

  function _openMeter(uint256 _startGas) internal view returns (Meter memory meter) {
    meter.startGas = _startGas;
    RelayerContext memory context = _relayerContext(IOperationExecutor(msg.sender));
    if (!context.relayerTransaction || !_sourceFrozen()) {
      return meter;
    }
    meter.relayerTransaction = true;
    meter.operationExecutorStartedEmpty = context.executorStartedEmpty;
    meter.executorHeadGas = context.executorHeadGas;
    meter.calldataGas = context.calldataGas;
    meter.operationExecutorStartBalance = TOKEN.balanceOf(msg.sender);
    meter.migrationExecutorStartedEmpty = ASSET.balanceOf(EXECUTOR) == 0;
    meter.destinationCachedAvailable = Caps(DESTINATION_PORTAL).$cachedAvailable();
  }

  // solhint-disable oxide/no-comments
  // Subsidy is paid only when the old portal is frozen. Before the freeze a deposit into the old portal and a
  // withdrawal back out through this executor would form a cycle that a farmer could run against the pot.
  // solhint-enable oxide/no-comments
  function _sourceFrozen() internal view returns (bool) {
    return IOxidePortal(SOURCE_PORTAL).$frozen();
  }

  function _pricedGas(IExecutor.Flow _flow, Meter memory _meter) internal view returns (uint256) {
    uint256 ceiling = migrationGasCeiling(_flow);
    uint256 gross = _meter.frameGas + TX_INTRINSIC_GAS + _meter.calldataGas + _meter.executorHeadGas + EXIT_PATH_GAS;
    if (_relayerHoldsNoToken()) {
      gross += FRESH_BALANCE_GAS;
      ceiling += FRESH_BALANCE_GAS;
    }
    uint256 operationExecutorRefund =
      _meter.operationExecutorStartedEmpty ? RESTORED_ZERO_SLOT_REFUND : RESTORED_SLOT_REFUND;
    if (!_meter.operationExecutorCredited) {
      gross += operationExecutorRefund;
    }
    uint256 refund = operationExecutorRefund
      + (_meter.migrationExecutorStartedEmpty ? RESTORED_ZERO_SLOT_REFUND : RESTORED_SLOT_REFUND);
    if (_meter.destinationCapsCleared) {
      refund += CLEARED_SLOT_REFUND;
    }
    refund = Math.min(refund, gross / 5);
    return Math.min(gross - refund, ceiling);
  }

  function _quoteSubsidy(uint256 _gas, uint256 _tokenPerEth) internal view returns (uint256) {
    if (_gas == 0 || _tokenPerEth == 0) {
      return 0;
    }
    Config memory cfg = $config;
    uint256 gasCost = Math.mulDiv(_gas * _cappedGasPrice(), _tokenPerEth, 1e18);
    uint256 subsidy = Math.min(gasCost + cfg.targetRelayerProfit, cfg.maxSubsidyPerOperation);
    return Math.min(subsidy, TOKEN.balanceOf(address(this)));
  }
}
