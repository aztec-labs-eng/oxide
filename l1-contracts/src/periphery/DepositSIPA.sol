// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TableSIPABase} from "./TableSIPABase.sol";

contract DepositSIPA is TableSIPABase {
  function INTENT() external pure override returns (Intent) {
    return Intent.Deposit;
  }

  function _execute(address, bytes calldata intentData, bytes calldata) internal pure override returns (bytes32) {
    return abi.decode(intentData, (bytes32));
  }
}
