// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";

import {FundingProof, FundingProofLib} from "@periphery/FundingProofLib.sol";
import {FundingProofFixture} from "@test/fixtures/FundingProofFixture.sol";

contract FundingProofGasHarness {
  function verify(FundingProof calldata proof, address token, address recipient)
    external
    view
    returns (address, uint256, bytes32)
  {
    return FundingProofLib.verify(proof, token, recipient);
  }
}

/// @dev Prints the gas of one funding-proof verification (single-receipt block, the e2e/anvil regime) so
///      CHEAPEST_SIPA_SWEEP_GAS bumps track what the proof adds to a sweep. Execution-only: calldata gas for the
///      proof bytes comes on top in a real tx.
contract FundingProofGasTest is Test {
  function test_MeasureVerifyGas() external {
    vm.roll(1000);
    address token = makeAddr("token");
    address funder = makeAddr("funder");
    address sipa = makeAddr("sipa");
    FundingProof memory proof = FundingProofFixture.register(999, token, funder, sipa, 1000e18);

    FundingProofGasHarness harness = new FundingProofGasHarness();
    harness.verify(proof, token, sipa);
    uint256 gasUsed = vm.lastCallGas().gasTotalUsed;
    console2.log("funding proof verify gas (single-receipt block)", gasUsed);
    console2.log("proof calldata bytes (header + nodes)", proof.header.length + proof.receiptProof[0].length);
  }
}
