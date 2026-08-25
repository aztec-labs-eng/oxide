// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";

contract DepositSIPA is SIPABase {
  function _execute(address, bytes calldata intentData, bytes calldata)
    internal
    pure
    override
    returns (Routing memory)
  {
    require(intentData.length == 32, Errors.DepositSIPA__InvalidIntentDataLength());
    bytes32 recipientCommitment = abi.decode(intentData, (bytes32));
    return Routing({feeRecipient: address(0), fee: 0, remainderRecipient: recipientCommitment});
  }
}
