// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {ThreePoolLib} from "./ThreePoolLib.sol";
import {IForwardingTable} from "./interfaces/IForwardingTable.sol";

contract DepositSIPA is SIPABase {
  constructor(IForwardingTable table) SIPABase(table) {}

  receive() external payable {}

  function _execute(address token, bytes calldata intentData, bytes calldata)
    internal
    override
    returns (Routing memory)
  {
    address settledToken = ThreePoolLib.swapToDai(token);
    bytes32 recipientCommitment = abi.decode(intentData, (bytes32));
    return Routing({token: settledToken, fee: 0, remainderRecipient: recipientCommitment});
  }
}
