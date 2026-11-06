// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";

import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {MultiStepExecutor} from "@periphery/MultiStepExecutor.sol";

import {RelayedExit} from "@test/periphery/RelayedExit.sol";
import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";

contract ExecutorMulticall {
  function relay(OperationExecutor _executor, address _target, bytes[] calldata _calls, IERC20 _token) external {
    uint256 payout;
    for (uint256 i = 0; i < _calls.length; i++) {
      payout += _executor.execute(_target, _calls[i], _token, 0, 0, 0);
    }
    _token.transfer(msg.sender, payout);
  }
}

contract BatchWithdrawer {
  function relay(address _portal, bytes[] calldata _calls, IERC20 _token, uint256 _minPayout) external {
    uint256 balanceBefore = _token.balanceOf(address(this));
    for (uint256 i = 0; i < _calls.length; i++) {
      Address.functionCall(_portal, _calls[i]);
    }
    uint256 payout = _token.balanceOf(address(this)) - balanceBefore;
    require(payout >= _minPayout, "short payout");
    _token.transfer(msg.sender, payout);
  }
}

contract WithdrawalBatchSpikeTest is RelayedExit {
  uint256 internal constant SPIKE_DEPTH = 5;

  enum Mode {
    Separate,
    Multicall,
    Batch
  }

  enum Kind {
    Plain,
    MultiStep,
    Mixed
  }

  ExecutorMulticall internal multicall;
  BatchWithdrawer internal batcher;
  MultiStepExecutor internal multiStep;

  function setUp() public override {
    super.setUp();
    vm.prank(OWNER);
    plainWithdrawalSubsidy.setFlowPricing(
      IExecutor.Flow.Withdrawal, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: type(uint256).max, maxSubsidy: 0})
    );
    multicall = new ExecutorMulticall();
    batcher = new BatchWithdrawer();
    multiStep = new MultiStepExecutor();
    _fund(WITHDRAWAL_RELAYER, 1);
    _fund(WITHDRAWAL_FEE_BENEFICIARY, 1);
    _fund(address(multicall), 1);
    _fund(address(batcher), 1);
  }

  function test_Separate_1() external givenTeeIsRegistered("tee") {
    _measure(Mode.Separate, Kind.Plain, 1, SPIKE_DEPTH);
  }

  function test_Separate_2() external givenTeeIsRegistered("tee") {
    _measure(Mode.Separate, Kind.Plain, 2, SPIKE_DEPTH);
  }

  function test_Separate_4() external givenTeeIsRegistered("tee") {
    _measure(Mode.Separate, Kind.Plain, 4, SPIKE_DEPTH);
  }

  function test_Separate_8() external givenTeeIsRegistered("tee") {
    _measure(Mode.Separate, Kind.Plain, 8, SPIKE_DEPTH);
  }

  function test_Separate_16() external givenTeeIsRegistered("tee") {
    _measure(Mode.Separate, Kind.Plain, 16, SPIKE_DEPTH);
  }

  function test_Multicall_1() external givenTeeIsRegistered("tee") {
    _measure(Mode.Multicall, Kind.Plain, 1, SPIKE_DEPTH);
  }

  function test_Multicall_2() external givenTeeIsRegistered("tee") {
    _measure(Mode.Multicall, Kind.Plain, 2, SPIKE_DEPTH);
  }

  function test_Multicall_4() external givenTeeIsRegistered("tee") {
    _measure(Mode.Multicall, Kind.Plain, 4, SPIKE_DEPTH);
  }

  function test_Multicall_8() external givenTeeIsRegistered("tee") {
    _measure(Mode.Multicall, Kind.Plain, 8, SPIKE_DEPTH);
  }

  function test_Multicall_16() external givenTeeIsRegistered("tee") {
    _measure(Mode.Multicall, Kind.Plain, 16, SPIKE_DEPTH);
  }

  function test_Batch_1() external givenTeeIsRegistered("tee") {
    _measure(Mode.Batch, Kind.Plain, 1, SPIKE_DEPTH);
  }

  function test_Batch_2() external givenTeeIsRegistered("tee") {
    _measure(Mode.Batch, Kind.Plain, 2, SPIKE_DEPTH);
  }

  function test_Batch_4() external givenTeeIsRegistered("tee") {
    _measure(Mode.Batch, Kind.Plain, 4, SPIKE_DEPTH);
  }

  function test_Batch_8() external givenTeeIsRegistered("tee") {
    _measure(Mode.Batch, Kind.Plain, 8, SPIKE_DEPTH);
  }

  function test_Batch_16() external givenTeeIsRegistered("tee") {
    _measure(Mode.Batch, Kind.Plain, 16, SPIKE_DEPTH);
  }

  function test_BusySeparate_8() external givenTeeIsRegistered("tee") {
    _measure(Mode.Separate, Kind.Plain, 8, 12);
  }

  function test_BusyBatch_8() external givenTeeIsRegistered("tee") {
    _measure(Mode.Batch, Kind.Plain, 8, 12);
  }

  function test_MultiStepSeparate_8() external givenTeeIsRegistered("tee") {
    _measure(Mode.Separate, Kind.MultiStep, 8, SPIKE_DEPTH);
  }

  function test_MultiStepBatch_8() external givenTeeIsRegistered("tee") {
    _measure(Mode.Batch, Kind.MultiStep, 8, SPIKE_DEPTH);
  }

  function test_MixedSeparate_8() external givenTeeIsRegistered("tee") {
    _measure(Mode.Separate, Kind.Mixed, 8, SPIKE_DEPTH);
  }

  function test_MixedBatch_2() external givenTeeIsRegistered("tee") {
    _measure(Mode.Batch, Kind.Mixed, 2, SPIKE_DEPTH);
  }

  function test_MixedBatch_8() external givenTeeIsRegistered("tee") {
    _measure(Mode.Batch, Kind.Mixed, 8, SPIKE_DEPTH);
  }

  function test_MixedBatch_16() external givenTeeIsRegistered("tee") {
    _measure(Mode.Batch, Kind.Mixed, 16, SPIKE_DEPTH);
  }

  function _measure(Mode _mode, Kind _kind, uint256 _n, uint256 _depth) internal {
    address tipRecipient = _mode == Mode.Batch ? address(batcher) : address(operationExecutor);
    bytes[] memory calls = _withdrawals(_kind, _n, _depth, tipRecipient);
    IERC20 token = _payoutToken();
    uint256 relayerBefore = token.balanceOf(WITHDRAWAL_RELAYER);
    uint256 total;
    if (_mode == Mode.Separate) {
      for (uint256 i = 0; i < _n; i++) {
        bytes memory outer = abi.encodeCall(OperationExecutor.execute, (address(portal), calls[i], token, 0, 0, 0));
        uint256 txGas = _send(address(operationExecutor), outer);
        console2.log("separate tx", i, txGas);
        total += txGas;
      }
    } else if (_mode == Mode.Multicall) {
      bytes memory outer = abi.encodeCall(ExecutorMulticall.relay, (operationExecutor, address(portal), calls, token));
      total = _send(address(multicall), outer);
    } else {
      bytes memory outer = abi.encodeCall(BatchWithdrawer.relay, (address(portal), calls, token, 0));
      total = _send(address(batcher), outer);
    }
    assertEq(token.balanceOf(WITHDRAWAL_RELAYER) - relayerBefore, _n * RELAYED_WITHDRAWAL_TIP, "relayer tips");
    console2.log("mode", uint256(_mode));
    console2.log("kind", uint256(_kind));
    console2.log("depth", _depth);
    console2.log("n", _n);
    console2.log("total gas", total);
    console2.log("gas per withdrawal", total / _n);
  }

  function _send(address _to, bytes memory _outer) internal returns (uint256) {
    vm.prank(WITHDRAWAL_RELAYER, WITHDRAWAL_RELAYER);
    (bool ok, bytes memory ret) = _to.call(_outer);
    if (!ok) {
      console2.logBytes(ret);
      revert("the relay reverted");
    }
    Vm.Gas memory g = vm.lastCallGas();
    uint256 spent = uint256(g.gasTotalUsed);
    uint256 refund = uint256(int256(g.gasRefunded));
    uint256 txGas = spent - (refund < spent / 5 ? refund : spent / 5);
    uint256 floorGas = 21_000 + 10 * _calldataTokens(_outer);
    console2.log("calldata bytes", _outer.length);
    console2.log("calldata floor", floorGas);
    return txGas > floorGas ? txGas : floorGas;
  }

  function _calldataTokens(bytes memory _data) internal pure returns (uint256 tokens) {
    for (uint256 i = 0; i < _data.length; i++) {
      tokens += _data[i] == 0 ? 1 : 4;
    }
  }

  function _withdrawals(Kind _kind, uint256 _n, uint256 _depth, address _tipRecipient)
    internal
    returns (bytes[] memory calls)
  {
    WithdrawParams[] memory params = new WithdrawParams[](_n);
    bytes[] memory userPayloads = new bytes[](_n);
    bytes32[] memory leaves = new bytes32[](1 << _depth);
    for (uint256 i = 0; i < _n; i++) {
      address recipient = makeAddr(string.concat("batchRecipient", vm.toString(i)));
      params[i] = _relayedWithdrawalParams(recipient, i, keccak256(abi.encode("batchWithdrawal", i)));
      if (_kind == Kind.MultiStep || (_kind == Kind.Mixed && i % 2 == 1)) {
        userPayloads[i] = abi.encode(
          MultiStepExecutor.UserPayload({
            relayerTip: RELAYED_WITHDRAWAL_TIP,
            recoveryCommitment: keccak256(abi.encode("recovery", i)),
            remainderRecipient: recipient,
            transfers: new MultiStepExecutor.Transfer[](0),
            steps: new MultiStepExecutor.Step[](0)
          })
        );
        params[i].executor = address(multiStep);
        params[i].userPayloadHash = Hash.sha256ToField(userPayloads[i]);
      }
      leaves[i] = _messageHash(params[i]);
    }
    bytes32[][] memory levels = _levels(leaves, _depth);
    vm.prank(address(rollup));
    wiredOutbox.insert(Epoch.wrap(RELAYED_WITHDRAWAL_EPOCH), RELAYED_WITHDRAWAL_CHECKPOINTS, levels[_depth][0]);
    _fund(address(portal), _n * RELAYED_WITHDRAWAL_AMOUNT);

    calls = new bytes[](_n);
    for (uint256 i = 0; i < _n; i++) {
      bytes32[] memory path = new bytes32[](_depth);
      uint256 index = i;
      for (uint256 h = 0; h < _depth; h++) {
        path[h] = levels[h][index ^ 1];
        index >>= 1;
      }
      IOxidePortal.WithdrawArgs memory args = _relayedWithdrawArgs(params[i], path, _tipRecipient);
      if (userPayloads[i].length > 0) {
        args.userPayload = userPayloads[i];
      }
      calls[i] = abi.encodeCall(IOxidePortal.withdraw, (args));
    }
  }

  function _levels(bytes32[] memory _leaves, uint256 _depth) internal pure returns (bytes32[][] memory levels) {
    levels = new bytes32[][](_depth + 1);
    levels[0] = _leaves;
    for (uint256 h = 0; h < _depth; h++) {
      uint256 width = levels[h].length / 2;
      levels[h + 1] = new bytes32[](width);
      for (uint256 j = 0; j < width; j++) {
        levels[h + 1][j] = Hash.sha256ToField(bytes.concat(levels[h][2 * j], levels[h][2 * j + 1]));
      }
    }
  }
}
