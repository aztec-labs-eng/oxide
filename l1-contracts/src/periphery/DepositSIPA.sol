// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {SwapOnDepositLib} from "./SwapOnDepositLib.sol";
import {IForwardingTable} from "./interfaces/IForwardingTable.sol";

contract DepositSIPA is SIPABase {
  constructor(IForwardingTable table) SIPABase(table) {}

  // solhint-disable-next-line oxide/no-comments
  // A clone delegates to a cold implementation, so a 2300-gas `transfer()` or `send()` of ETH reverts.
  receive() external payable {}

  function _execute(address token, bytes calldata intentData, bytes calldata)
    internal
    override
    returns (Routing memory)
  {
    address settledToken = SwapOnDepositLib.settle(token);
    bytes32 recipientCommitment = abi.decode(intentData, (bytes32));
    return Routing({token: settledToken, fee: 0, remainderRecipient: recipientCommitment});
  }
}
