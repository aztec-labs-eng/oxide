// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Errors as AztecErrors} from "@aztec/core/libraries/Errors.sol";
import {Errors} from "@core/lib/Errors.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";
import {MessageRootLibBase} from "@test/core/MessageRootLibBase.t.sol";

contract MessageRootLibRemovedTest is MessageRootLibBase {
  struct Removed {
    uint256 number;
    bytes32 outHash;
    bytes32 leaf;
    MessageRootLib.Witness witness;
  }

  function test_GivenCheckpointWasPruned_WhenVerifyIsCalledUnderEachNumber() external {
    Removed memory removed = _proposeBeyondTheRing();
    chain.warpToPruneDue();
    rollup.prune();
    _propose(_leaves(4, 2));

    _assertRejectedUnderEachNumber(removed);
  }

  function test_GivenCheckpointWasInvalidated_WhenVerifyIsCalledUnderEachNumber() external {
    Removed memory removed = _proposeBeyondTheRing();
    chain.invalidate(removed.number);

    _assertRejectedUnderEachNumber(removed);
  }

  function test_GivenNumberIsReusedWithAnotherRoot_WhenVerifyIsCalledWithTheOldPath() external {
    bytes32[] memory leaves = _leaves(1, 2);
    uint256 number = _propose(leaves);
    MessageRootLib.Witness memory witness = _logWitness(leaves, 0, number, number);
    chain.invalidate(number);
    assertEq(_propose(_leaves(2, 2)), number);

    vm.expectPartialRevert(AztecErrors.MerkleLib__InvalidRoot.selector);
    lib.verify(leaves[0], witness);
  }

  function _proposeBeyondTheRing() internal returns (Removed memory removed) {
    chain.proposeProven(chain.ringSize() - 2);
    _propose(_leaves(1, 2));
    _propose(_leaves(2, 2));
    bytes32[] memory leaves = _leaves(3, 2);
    removed.number = _propose(leaves);
    removed.outHash = rollup.getCheckpoint(removed.number).outHash;
    removed.leaf = leaves[0];
    removed.witness = _logWitness(leaves, 0, removed.number, removed.number);
    lib.verify(removed.leaf, removed.witness);
  }

  function _assertRejectedUnderEachNumber(Removed memory _removed) internal {
    uint256 size = chain.ringSize();
    uint256 proven = rollup.getProvenCheckpointNumber();
    uint256 pending = rollup.getPendingCheckpointNumber();
    uint256 aliasNumber = _removed.number - size;
    assertLe(aliasNumber, proven);
    assertEq(rollup.getCheckpoint(aliasNumber).outHash, _removed.outHash);

    for (uint256 number = 0; number <= _removed.number + size; number++) {
      _removed.witness.checkpointNumber = number;
      if (number <= proven) {
        vm.expectRevert(Errors.MessageRoot__UseOutbox.selector);
      } else if (number <= pending) {
        vm.expectPartialRevert(AztecErrors.MerkleLib__InvalidRoot.selector);
      } else {
        vm.expectPartialRevert(AztecErrors.Rollup__UnavailableTempCheckpointLog.selector);
      }
      lib.verify(_removed.leaf, _removed.witness);
    }
  }
}
