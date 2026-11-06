// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20 as IERC20OZ} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {Intents} from "@periphery/Intent.sol";
import {DAI} from "@periphery/ThreePoolLib.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";

import {DepositSubsidyGasRowsFixture} from "@test/subsidy-check/fork/DepositSubsidyGasRowsFixture.sol";
import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";

interface VmCool {
  function cool(address) external;
}

contract SweepBatch {
  struct Call {
    address target;
    bytes data;
  }

  function run(Call[] calldata _calls) external {
    for (uint256 i = 0; i < _calls.length; i++) {
      (bool ok, bytes memory ret) = _calls[i].target.call(_calls[i].data);
      if (!ok) {
        assembly ("memory-safe") {
          revert(add(ret, 32), mload(ret))
        }
      }
    }
  }
}

contract DepositBatchSpikeTest is DepositSubsidyGasRowsFixture {
  SweepBatch internal batcher;
  uint256 internal nonce;
  mapping(bytes32 key => bytes outer) internal outers;
  mapping(bytes32 key => address[] sipas) internal staged;
  mapping(bytes32 key => uint256 n) internal counts;

  function _stageRows() internal override {
    batcher = new SweepBatch();
    uint256[5] memory ns = [uint256(1), 2, 4, 8, 16];
    for (uint256 f = 0; f < 2; f++) {
      _stageToday(f == 0);
      for (uint256 j = 0; j < ns.length; j++) {
        _stageBatch(f == 0, ns[j]);
      }
    }
  }

  function _key(string memory _kind, bool _first, uint256 _n) internal pure returns (bytes32) {
    return keccak256(abi.encode(_kind, _first, _n));
  }

  function _stage(bool _first) internal returns (address sipa, bytes memory intentData) {
    nonce++;
    intentData = _depositIntent(keccak256(abi.encode("spike", nonce)));
    sipa = _predictDepositSIPA(intentData);
    if (!_first) {
      _depositSIPA(intentData);
      deal(address(DAI), sipa, DEPOSIT);
      DepositSIPA(sipa).sweep(address(DAI), payer, intentData, "");
    }
    deal(address(DAI), sipa, DEPOSIT);
  }

  function _stageToday(bool _first) internal {
    (address sipa, bytes memory intentData) = _stage(_first);
    bytes memory inner =
      _subsidyCd(sipa, Intents.DEPOSIT, _recoveryCommitment("recovery"), IERC20(address(DAI)), intentData, "");
    bytes32 k = _key("today", _first, 1);
    outers[k] = abi.encodeCall(OperationExecutor.execute, (address(daiSubsidy), inner, IERC20OZ(address(DAI)), 0, 0, 0));
    staged[k].push(sipa);
    counts[k] = 1;
  }

  function _stageBatch(bool _first, uint256 _n) internal {
    uint256 perDeposit = _first ? 2 : 1;
    SweepBatch.Call[] memory calls = new SweepBatch.Call[](_n * perDeposit);
    bytes32 key = _key("batch", _first, _n);
    for (uint256 i = 0; i < _n; i++) {
      (address sipa, bytes memory intentData) = _stage(_first);
      staged[key].push(sipa);
      uint256 k = i * perDeposit;
      if (_first) {
        calls[k] = SweepBatch.Call({
          target: address(sipaFactory),
          data: abi.encodeCall(
            sipaFactory.deploySIPA,
            (
              address(depositSIPAImplementation),
              keccak256(intentData),
              _recoveryCommitment("recovery"),
              ROLLUP_VERSION,
              true,
              forwardingTable
            )
          )
        });
        k++;
      }
      calls[k] = SweepBatch.Call({
        target: sipa, data: abi.encodeCall(ISIPA.sweep, (address(DAI), holderRelayer, intentData, bytes("")))
      });
    }
    outers[key] = abi.encodeCall(SweepBatch.run, (calls));
    counts[key] = _n;
  }

  function _measure(string memory _kind, bool _first, uint256 _n) internal {
    bytes32 key = _key(_kind, _first, _n);
    bytes memory outer = outers[key];
    address[] memory sipas = staged[key];
    address target = keccak256(bytes(_kind)) == keccak256("today") ? address(operationExecutor) : address(batcher);
    _openNextInboxBucket();
    for (uint256 i = 0; i < sipas.length; i++) {
      _coolAll(sipas[i]);
    }
    VmCool(address(vm)).cool(address(batcher));
    vm.prank(holderRelayer, holderRelayer);
    (bool ok, bytes memory ret) = target.call(outer);
    if (!ok) {
      assembly ("memory-safe") {
        revert(add(ret, 32), mload(ret))
      }
    }
    uint256 txGas = RelayerTransaction.lastTxGas(outer);
    console2.log(_first ? "first sweep" : "resweep", _kind);
    console2.log("  n", _n, "tx gas", txGas);
    console2.log("  gas per deposit", txGas / _n);
  }

  function test_Today_First() external {
    _measure("today", true, 1);
  }

  function test_Today_Resweep() external {
    _measure("today", false, 1);
  }

  function test_Batch_First_1() external {
    _measure("batch", true, 1);
  }

  function test_Batch_First_2() external {
    _measure("batch", true, 2);
  }

  function test_Batch_First_4() external {
    _measure("batch", true, 4);
  }

  function test_Batch_First_8() external {
    _measure("batch", true, 8);
  }

  function test_Batch_First_16() external {
    _measure("batch", true, 16);
  }

  function test_Batch_Resweep_1() external {
    _measure("batch", false, 1);
  }

  function test_Batch_Resweep_2() external {
    _measure("batch", false, 2);
  }

  function test_Batch_Resweep_4() external {
    _measure("batch", false, 4);
  }

  function test_Batch_Resweep_8() external {
    _measure("batch", false, 8);
  }

  function test_Batch_Resweep_16() external {
    _measure("batch", false, 16);
  }
}
