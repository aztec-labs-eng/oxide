// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ChainlinkLib} from "@periphery/ChainlinkLib.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

contract ChainlinkLibTest is Test {
  int256 internal constant PRICE = 3000e8;
  uint256 internal constant HEARTBEAT = 1 hours;
  uint256 internal constant MAX_AGE = HEARTBEAT + ChainlinkLib.HEARTBEAT_GRACE;

  MockV3Aggregator internal feed;

  function setUp() public {
    vm.warp(1_800_000_000);
    feed = new MockV3Aggregator(8, PRICE);
  }

  function test_freshPrice_returnsTheAnswer() public view {
    assertEq(ChainlinkLib.freshPrice(AggregatorV3Interface(address(feed)), HEARTBEAT), uint256(PRICE));
  }

  function test_freshPrice_acceptsAnAnswerAtTheMaxAge() public {
    feed.setUpdatedAt(block.timestamp - MAX_AGE);
    assertEq(ChainlinkLib.freshPrice(AggregatorV3Interface(address(feed)), HEARTBEAT), uint256(PRICE));
  }

  function test_freshPrice_rejectsAnAnswerOlderThanTheMaxAge() public {
    feed.setUpdatedAt(block.timestamp - MAX_AGE - 1);
    assertEq(ChainlinkLib.freshPrice(AggregatorV3Interface(address(feed)), HEARTBEAT), ChainlinkLib.NO_PRICE);
  }

  function test_freshPrice_rejectsAnAnswerFromTheFuture() public {
    feed.setUpdatedAt(block.timestamp + 1);
    assertEq(ChainlinkLib.freshPrice(AggregatorV3Interface(address(feed)), HEARTBEAT), ChainlinkLib.NO_PRICE);
  }

  function test_freshPrice_rejectsANonPositiveAnswer() public {
    feed.setAnswer(0);
    assertEq(ChainlinkLib.freshPrice(AggregatorV3Interface(address(feed)), HEARTBEAT), ChainlinkLib.NO_PRICE);
    feed.setAnswer(-1);
    assertEq(ChainlinkLib.freshPrice(AggregatorV3Interface(address(feed)), HEARTBEAT), ChainlinkLib.NO_PRICE);
  }

  function test_freshPrice_rejectsAReadThatReverts() public {
    vm.mockCallRevert(address(feed), abi.encodeCall(AggregatorV3Interface.latestRoundData, ()), "No access");
    assertEq(ChainlinkLib.freshPrice(AggregatorV3Interface(address(feed)), HEARTBEAT), ChainlinkLib.NO_PRICE);
  }
}
