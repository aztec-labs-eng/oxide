// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {ThreePoolLib} from "./ThreePoolLib.sol";

contract DepositSIPAV2 is SIPABase {
  constructor(IDepositPool pool, uint256 fee) SIPABase(pool, fee) {}

  function INTENT() external pure override returns (Intent) {
    return Intent.DepositV2;
  }

  function _execute(address token, bytes calldata intentData, bytes calldata)
    internal
    override
    returns (Routing memory)
  {
    address settledToken = ThreePoolLib.swapToDai(token);
    (bytes32 recipientCommitment,,) = abi.decode(intentData, (bytes32, uint32, uint32));
    return Routing({token: settledToken, feeRecipient: address(0), fee: 0, remainderRecipient: recipientCommitment});
  }
}
