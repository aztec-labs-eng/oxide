// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";

uint256 constant DEPOSIT_FEE = 25e16;

contract DepositSIPA is SIPABase {
  constructor(IDepositPool pool, uint256 fee) SIPABase(pool, fee) {}

  function INTENT() external pure override returns (Intent) {
    return Intent.Deposit;
  }

  function _execute(address, bytes calldata intentData, bytes calldata)
    internal
    pure
    override
    returns (Routing memory)
  {
    bytes32 recipientCommitment = abi.decode(intentData, (bytes32));
    return Routing({feeRecipient: address(0), fee: 0, remainderRecipient: recipientCommitment});
  }
}
