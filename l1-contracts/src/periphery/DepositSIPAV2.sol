// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";

/// @notice The deposit intent: forward a stealth deposit to its L2 recipient with no fee and no side effect.
///         `intentData` is `abi.encode(recipientCommitment, day, nonce)`; the sweep bridges the whole balance to the
///         commitment, so this is behaviorally the plain SIPA sweep.
contract DepositSIPAV2 is SIPABase {
  constructor(IDepositPool pool, uint256 fee) SIPABase(pool, fee) {}

  function INTENT() external pure override returns (Intent) {
    return Intent.DepositV2;
  }

  /// @dev No token action; the routing sends zero fee and the whole remainder to the decoded recipient.
  function _execute(address, bytes calldata intentData, bytes calldata)
    internal
    pure
    override
    returns (Routing memory)
  {
    (bytes32 recipientCommitment,,) = abi.decode(intentData, (bytes32, uint32, uint32));
    return Routing({feeRecipient: address(0), fee: 0, remainderRecipient: recipientCommitment});
  }
}
