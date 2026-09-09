// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {ProverClaimLib} from "@periphery/ProverClaimLib.sol";

contract PoolInvariantsTest is Test {
  function test_EpochOutHashTreeHeightMatchesMaxCheckpointsPerEpoch() external pure {
    assertEq(1 << ProverClaimLib.EPOCH_OUT_HASH_TREE_HEIGHT, Constants.MAX_CHECKPOINTS_PER_EPOCH);
  }
}
