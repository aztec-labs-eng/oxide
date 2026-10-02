// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";

uint256 constant DEPOSIT_FEE = 25e16;

contract DepositSIPA is SIPABase {
  constructor(IOxidePortal portal_, uint256 fee, ICurve3Pool threePool_) SIPABase(portal_, fee, threePool_) {}

  function INTENT() external pure override returns (Intent) {
    return Intent.Deposit;
  }

  function _execute(address token, bytes calldata intentData, bytes calldata)
    internal
    override
    returns (Routing memory)
  {
    address settledToken = _swapToDai(token);
    bytes32 recipientCommitment = abi.decode(intentData, (bytes32));
    return Routing({token: settledToken, feeRecipient: address(0), fee: 0, remainderRecipient: recipientCommitment});
  }
}
