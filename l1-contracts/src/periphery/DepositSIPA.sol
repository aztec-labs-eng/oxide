// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";

// 0.25 USD in an 18-decimal stablecoin: what a plain bridge sweep pays its relayer.
uint256 constant DEPOSIT_FEE = 25e16;

/// @notice The deposit intent: forward a stealth deposit to its L2 recipient with no fee and no side effect.
///         `intentData` is the abi-encoded recipient commitment; the sweep bridges the whole balance to it, so this is
///         behaviorally the plain SIPA sweep.
contract DepositSIPA is SIPABase {
  constructor(IDepositPool pool, uint256 fee) SIPABase(pool, fee) {}

  function INTENT() external pure override returns (Intent) {
    return Intent.Deposit;
  }

  /// @dev No token action; the routing sends zero fee and the whole remainder to the decoded recipient.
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
