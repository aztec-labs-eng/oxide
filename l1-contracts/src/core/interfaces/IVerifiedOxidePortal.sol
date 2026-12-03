// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

interface IVerifiedOxidePortal is IOxidePortal {
  function DEPOSIT_AUTH() external view returns (bytes32);
}
