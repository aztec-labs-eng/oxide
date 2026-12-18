// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Test} from "forge-std/Test.sol";
import {OutTree} from "@test/helpers/OutTree.sol";

contract OutTreeTest is Test {
  bytes32 internal constant AZTEC_ROOT_OF_FIRST_THREE_MESSAGES =
    0x008deff57b628997a8e8d2187336a2f7f3597fa19cd0653b99082022069e751d;
  bytes32 internal constant AZTEC_OUT_HASH_OF_SINGLE_TX_CHECKPOINT =
    0x007c92c6cf05665e1c02a305370a4d38bcb8b555261c6b39c862f8c067d6bcb7;

  function test_GivenMessagesOfAnAztecCheckpoint_WhenTheTreesAreBuilt() external pure {
    bytes32[] memory messages = new bytes32[](8);
    messages[0] = 0x004b8b814288544866292d9d0e66869207628fb0ef8120c59ec1d969a085d5d5;
    messages[1] = 0x0075c5d0fc08d5578600928d2fc6cd1e63a2b87266a45558135a2912c5a7d6e6;
    messages[2] = 0x0019574cfd6834b8c08012b12c6b178d65c27335e1001c1337996f4f460c2cf1;
    messages[3] = 0x000624d1d08e5c487711876584ae580b46b81854bc8e45e42e822ef18df136ff;
    messages[4] = 0x00b78383bdbff11e85552243f1429b8d83334d734dc92e1062b8a04371de5f88;
    messages[5] = 0x005b33017fa3cd1861669d2fd5621ba61db7a72646a9b459897a55780eeeb64e;
    messages[6] = 0x00a1d3d6c8bc4848ef2e4d256253773447d1b39deedd2d70248a2160c765afc2;
    messages[7] = 0x00e1d211a34da229f26780fc7baa5a6ca0a35b7e0fea52ea082e35cd064db33d;

    bytes32[] memory firstThree = new bytes32[](3);
    for (uint256 i = 0; i < firstThree.length; i++) {
      firstThree[i] = messages[i];
    }
    assertEq(OutTree.root(firstThree), AZTEC_ROOT_OF_FIRST_THREE_MESSAGES);

    bytes32[] memory checkpointRoots = new bytes32[](1);
    checkpointRoots[0] = OutTree.root(messages);
    assertEq(OutTree.epochRoot(checkpointRoots), AZTEC_OUT_HASH_OF_SINGLE_TX_CHECKPOINT);
  }
}
