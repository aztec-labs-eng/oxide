// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IForwardingTable} from "./IForwardingTable.sol";

interface ISIPAFactory {
  function IMPLEMENTATION() external view returns (address);

  function FORWARDING_TABLE() external view returns (IForwardingTable);

  function isSIPA(address caller) external view returns (bool);

  function predictSIPA(bytes32 intentHash, bytes32 recoveryCommitment, bool resweepable) external view returns (address);

  function deploySIPA(bytes32 intentHash, bytes32 recoveryCommitment, bool resweepable) external returns (address);
}
