// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {SkyEscrow} from "@periphery/experiments/sky/SkyEscrow.sol";
import {SkyEscrowSubsidy} from "@periphery/experiments/sky/SkyEscrowSubsidy.sol";

library SkyRelayerTransaction {
  struct Receipt {
    uint256 tip;
    uint256 pricedGas;
    uint256 subsidy;
    uint256 txGas;
    uint256 refunded;
    uint256 gasTotalUsed;
  }

  Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
  uint256 internal constant TX_INTRINSIC_GAS = 21_000;
  uint256 internal constant RELAYER_EXTRA_CALLDATA_GAS = 2 * 32 * (16 - 4);

  function executeCall(address _subsidy, SkyEscrow.Args memory _args, IERC20 _payoutToken)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encodeCall(
      OperationExecutor.execute,
      (_subsidy, abi.encodeCall(SkyEscrowSubsidy.deployAndExecuteForSubsidy, (_args)), _payoutToken, 0, 0, 0)
    );
  }

  function send(address _from, address _to, bytes memory _calldata) internal returns (Receipt memory receipt) {
    VM.recordLogs();
    VM.prank(_from, _from);
    (bool ok, bytes memory ret) = _to.call(_calldata);
    if (!ok) {
      assembly ("memory-safe") {
        revert(add(ret, 32), mload(ret))
      }
    }
    (receipt.txGas, receipt.refunded, receipt.gasTotalUsed) = lastTxGas(_calldata);
    _readSubsidyEvent(receipt);
  }

  function relayerAccepts(uint256 _payout, uint256 _txGas, uint256 _gasPrice, uint256 _tokenWeiPerEth)
    internal
    pure
    returns (bool)
  {
    uint256 gasToCover = _txGas + RELAYER_EXTRA_CALLDATA_GAS;
    return _payout >= Math.mulDiv(gasToCover * _gasPrice, _tokenWeiPerEth, 1e18, Math.Rounding.Ceil);
  }

  function _readSubsidyEvent(Receipt memory receipt) private {
    Vm.Log[] memory logs = VM.getRecordedLogs();
    for (uint256 i = 0; i < logs.length; i++) {
      if (logs[i].topics.length > 0 && logs[i].topics[0] == SkyEscrowSubsidy.EscrowSubsidized.selector) {
        (receipt.tip, receipt.pricedGas, receipt.subsidy) = abi.decode(logs[i].data, (uint256, uint256, uint256));
      }
    }
  }

  function lastTxGas(bytes memory _calldata)
    internal
    view
    returns (uint256 txGas, uint256 refunded, uint256 gasTotalUsed)
  {
    Vm.Gas memory gas = VM.lastCallGas();
    gasTotalUsed = uint256(gas.gasTotalUsed);
    uint256 total = TX_INTRINSIC_GAS + calldataGas(_calldata) + gasTotalUsed;
    refunded = uint256(int256(gas.gasRefunded));
    txGas = total - (refunded < total / 5 ? refunded : total / 5);
  }

  function calldataGas(bytes memory _data) internal pure returns (uint256 total) {
    for (uint256 i = 0; i < _data.length; i++) {
      total += _data[i] == 0 ? 4 : 16;
    }
  }
}
