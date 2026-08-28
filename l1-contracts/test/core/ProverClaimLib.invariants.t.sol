// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {ProverClaimLib} from "@core/lib/ProverClaimLib.sol";

/// @notice Compile-time invariants on the Atlatl prover-claim constants.
contract ProverClaimLibInvariantsTest is Test {
  function test_EpochOutHashTreeHeightMatchesMaxCheckpointsPerEpoch() external pure {
    // `1 << EPOCH_OUT_HASH_TREE_HEIGHT == Constants.MAX_CHECKPOINTS_PER_EPOCH` keeps the
    // checkpoint-position derivation (`messageLeafIndex >> (path.length -
    // EPOCH_OUT_HASH_TREE_HEIGHT)`) landing at the right depth. If `MAX_CHECKPOINTS_PER_EPOCH` is
    // bumped upstream without re-deriving the height, this test fails CI before deploy.
    assertEq(1 << ProverClaimLib.EPOCH_OUT_HASH_TREE_HEIGHT, Constants.MAX_CHECKPOINTS_PER_EPOCH);
  }
}

