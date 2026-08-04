// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";
import {stdJson} from "forge-std/StdJson.sol";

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
  using stdJson for string;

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

  /// @dev Real mainnet USDC Transfer at ~95th-percentile depth on both axes (txIndex 904 in a 1090-receipt block,
  ///      log 175 of 194 in its receipt, 7-node trie walk). See build_mainnet_funding_proof.mjs for the survey.
  function test_MeasureVerifyGas_MainnetP95Depth() external {
    _verifyMainnetFixture("test/fixtures/mainnet_funding_proof_deep.json", "p95 depth");
  }

  /// @dev Real mainnet USDC Transfer inside the largest receipt observed in the provable window (500 logs,
  ///      ~79KB leaf). Receipt size, not trie depth, dominates verify gas.
  function test_MeasureVerifyGas_MainnetBigReceipt() external {
    _verifyMainnetFixture("test/fixtures/mainnet_funding_proof_big_receipt.json", "big receipt");
  }

  /// @dev Verifies a committed real-mainnet fixture (see build_mainnet_funding_proof.mjs) against the values the
  ///      proven log carries, and prints its gas so the near-worst-case cost of a funding proof stays measured,
  ///      not assumed.
  function _verifyMainnetFixture(string memory fixture, string memory label) private {
    string memory j = vm.readFile(fixture);
    FundingProof memory proof = FundingProof({
      blockNumber: j.readUint(".blockNumber"),
      header: j.readBytes(".header"),
      txIndex: j.readUint(".txIndex"),
      receiptProof: j.readBytesArray(".receiptProof"),
      logIndex: j.readUint(".logIndex")
    });
    vm.roll(proof.blockNumber + 100);
    vm.setBlockhash(proof.blockNumber, keccak256(proof.header));

    FundingProofGasHarness harness = new FundingProofGasHarness();
    (address funder, uint256 amount, bytes32 fundingId) =
      harness.verify(proof, j.readAddress(".token"), j.readAddress(".recipient"));

    assertEq(funder, j.readAddress(".funder"), "funder");
    assertEq(amount, j.readUint(".amount"), "amount");
    assertEq(
      fundingId, keccak256(abi.encodePacked(keccak256(proof.header), proof.txIndex, proof.logIndex)), "fundingId"
    );

    uint256 proofBytes = proof.header.length;
    for (uint256 i = 0; i < proof.receiptProof.length; i++) {
      proofBytes += proof.receiptProof[i].length;
    }
    console2.log(string.concat("funding proof verify gas (mainnet, ", label, ")"), vm.lastCallGas().gasTotalUsed);
    console2.log("txIndex / logIndex / proof nodes", proof.txIndex, proof.logIndex, proof.receiptProof.length);
    console2.log("proof calldata bytes (header + nodes)", proofBytes);
  }
}
