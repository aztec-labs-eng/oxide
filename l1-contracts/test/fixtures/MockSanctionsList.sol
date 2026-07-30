// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ISanctionsList} from "@periphery/interfaces/ISanctionsList.sol";

/// @dev Sanctions oracle stand-in with the Chainalysis interface: flags exactly the addresses a test marks.
contract MockSanctionsList is ISanctionsList {
  mapping(address addr => bool flagged) public sanctioned;

  function setSanctioned(address addr, bool flagged) external {
    sanctioned[addr] = flagged;
  }

  function isSanctioned(address addr) external view returns (bool) {
    return sanctioned[addr];
  }
}
