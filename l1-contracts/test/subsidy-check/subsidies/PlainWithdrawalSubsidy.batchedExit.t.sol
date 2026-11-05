// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {RelayedExit} from "@test/periphery/RelayedExit.sol";
import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";

contract BatchingRelayer {
  function relay(address _portal, bytes calldata _first, bytes calldata _second) external {
    (bool ok,) = _portal.call(_first);
    require(ok, "the first withdrawal reverted");
    (ok,) = _portal.call(_second);
    require(ok, "the second withdrawal reverted");
  }
}

contract PlainWithdrawalSubsidyBatchedExitTest is RelayedExit {
  function _withdrawalCalls(address _tipRecipient) internal returns (bytes memory first, bytes memory second) {
    WithdrawParams memory a = _relayedWithdrawalParams(makeAddr("firstRecipient"), 0, keccak256("first"));
    WithdrawParams memory b = _relayedWithdrawalParams(makeAddr("secondRecipient"), 1, keccak256("second"));
    bytes32 leafA = _messageHash(a);
    bytes32 leafB = _messageHash(b);
    bytes32[] memory pathA = _pathOfLength(RELAYED_WITHDRAWAL_PATH_DEPTH);
    bytes32[] memory pathB = _pathOfLength(RELAYED_WITHDRAWAL_PATH_DEPTH);
    pathA[0] = leafB;
    pathB[0] = leafA;
    bytes32 root = Hash.sha256ToField(bytes.concat(leafA, leafB));
    for (uint256 height = 1; height < RELAYED_WITHDRAWAL_PATH_DEPTH; height++) {
      root = Hash.sha256ToField(bytes.concat(root, pathA[height]));
    }
    _insertRelayedWithdrawalRoot(root);
    first = abi.encodeCall(IOxidePortal.withdraw, (_relayedWithdrawArgs(a, pathA, _tipRecipient)));
    second = abi.encodeCall(IOxidePortal.withdraw, (_relayedWithdrawArgs(b, pathB, _tipRecipient)));
  }

  function test_Gap_OX1709_GivenTwoWithdrawalsInOneTransaction_ThenBothGetASubsidy()
    external
    givenTeeIsRegistered("tee")
  {
    BatchingRelayer batcher = new BatchingRelayer();
    (bytes memory first, bytes memory second) = _withdrawalCalls(address(batcher));
    _fund(address(portal), 2 * RELAYED_WITHDRAWAL_AMOUNT);
    _fund(WITHDRAWAL_FEE_BENEFICIARY, 1);
    uint256 quote = plainWithdrawalSubsidy.quoteSubsidy(IExecutor.Flow.Withdrawal);
    uint256 potBefore = underlying.balanceOf(address(plainWithdrawalSubsidy));
    bytes memory batch = abi.encodeCall(BatchingRelayer.relay, (address(portal), first, second));

    vm.prank(WITHDRAWAL_RELAYER, WITHDRAWAL_RELAYER);
    (bool ok,) = address(batcher).call(batch);
    require(ok, "the batch reverted");

    uint256 txGas = RelayerTransaction.lastTxGas(batch);
    uint256 paid = potBefore - underlying.balanceOf(address(plainWithdrawalSubsidy));
    console2.log("two withdrawals in one transaction: tx gas", txGas, "paid", paid);
    assertGt(quote, 0, "one withdrawal gets no subsidy, so the witness tests nothing");
    assertEq(paid, 2 * quote, "OX-1709: the second withdrawal of the transaction is no longer paid");
  }
}
