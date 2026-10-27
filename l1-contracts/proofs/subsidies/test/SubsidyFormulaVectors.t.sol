// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {SubsidyFormulasHost} from "./generated/SubsidyFormulas.sol";

contract SubsidyFormulaVectorsTest is Test {
  string internal constant VECTORS = "proofs/subsidies/test/generated/vectors.txt";

  function test_theSolidityFormulasGiveTheZ3ModelResultOnEveryVector() public {
    SubsidyFormulasHost formulas = new SubsidyFormulasHost();
    string[] memory lines = vm.split(vm.readFile(VECTORS), "\n");
    uint256 checked;
    for (uint256 i = 0; i < lines.length; i++) {
      if (bytes(lines[i]).length == 0) {
        continue;
      }
      string[] memory fields = vm.split(lines[i], " ");
      bytes4 selector = bytes4(keccak256(bytes(fields[0])));
      (bool ok, bytes memory out) = address(formulas).call(abi.encodePacked(selector, vm.parseBytes(fields[3])));
      assertEq(!ok, vm.parseBool(fields[1]), lines[i]);
      if (ok) {
        assertEq(abi.decode(out, (uint256)), vm.parseUint(fields[2]), lines[i]);
      }
      checked++;
    }
    assertGt(checked, 0);
  }
}
