// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";

library CeilingRule {
  Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

  uint256 internal constant MAX_PERCENT_ABOVE = 10;

  function insideTheBound(uint256 _ceiling, uint256 _chainCost) internal pure returns (bool) {
    return _chainCost <= _ceiling && _ceiling <= _upperBound(_chainCost);
  }

  function assertBoundsTheHonestCost(string memory _row, uint256 _ceiling, uint256 _chainCost) internal pure {
    VM.assertLe(
      _chainCost,
      _ceiling,
      string.concat(_row, ": the ceiling sits under the chain cost of the most expensive honest relay")
    );
    VM.assertLe(
      _ceiling,
      _upperBound(_chainCost),
      string.concat(_row, ": the ceiling is more than 10% above the chain cost of the most expensive honest relay")
    );
  }

  function assertOutsideTheBound(string memory _row, uint256 _ceiling, uint256 _chainCost) internal pure {
    VM.assertFalse(
      insideTheBound(_ceiling, _chainCost),
      string.concat(_row, ": a known ceiling gap is inside its bound: remove it from gas_rows.CEILING_GAP_ROWS")
    );
  }

  function _upperBound(uint256 _chainCost) private pure returns (uint256) {
    return (_chainCost * (100 + MAX_PERCENT_ABOVE)) / 100;
  }
}
