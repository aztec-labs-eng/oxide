// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DAI, USDC, USDT, THREE_POOL} from "@test/helpers/MainnetDefi.sol";

import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";

import {DefiNetwork, DefiNetworkFile} from "../../script/DefiNetwork.sol";

contract DefiNetworkMainnetForkTest is MainnetForkFixture {
  function setUp() public override {
    _selectMainnetFork();
  }

  function test_GivenTheMainnetFile_ThenItMatchesTheMainnetState() external view {
    DefiNetworkFile.requireMatchesChain(DefiNetworkFile.read("mainnet"));
  }

  function test_GivenTheMainnetFile_ThenItMatchesTheMainnetTestConstants() external view {
    DefiNetwork memory n = DefiNetworkFile.read("mainnet");
    assertEq(n.dai, address(DAI), "tokens.dai");
    assertEq(n.usdc, address(USDC), "tokens.usdc");
    assertEq(n.usdt, address(USDT), "tokens.usdt");
    assertEq(n.curveThreePool, address(THREE_POOL), "curve.threePool");
  }
}
