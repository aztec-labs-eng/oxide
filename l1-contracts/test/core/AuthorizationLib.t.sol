// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {AuthorizationLib} from "@core/lib/AuthorizationLib.sol";

contract AuthorizationLibTest is Test {
  function test_matchesTheSharedVector() public {
    string memory json = vm.readFile("test/fixtures/authorization_vector.json");
    address depositor = vm.parseJsonAddress(json, ".depositor");
    bytes32 recipientCommitment = vm.parseJsonBytes32(json, ".recipientCommitment");
    uint256 maxAmount = vm.parseJsonUint(json, ".maxAmount");
    uint256 deadline = vm.parseJsonUint(json, ".deadline");

    assertEq(
      AuthorizationLib.contentHash(depositor, recipientCommitment, maxAmount, deadline),
      vm.parseJsonBytes32(json, ".content")
    );

    vm.chainId(vm.parseJsonUint(json, ".chainId"));
    assertEq(
      AuthorizationLib.leaf(
        vm.parseJsonBytes32(json, ".depositAuth"),
        vm.parseJsonUint(json, ".rollupVersion"),
        vm.parseJsonAddress(json, ".portal"),
        depositor,
        recipientCommitment,
        maxAmount,
        deadline
      ),
      vm.parseJsonBytes32(json, ".leaf")
    );
  }
}
