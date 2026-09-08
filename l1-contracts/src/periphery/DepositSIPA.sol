// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";

// Relayer fee a plain deposit sweep charges: 0.25 USD in an 18-decimal stablecoin.
uint256 constant DEPOSIT_FEE = 25e16;

/// @title DepositSIPA
/// @notice The plain deposit intent: a payment sent to this address is bridged to the L2 recipient it was derived
///         for, less the relayer's fee. Nothing else happens.
/// @dev `intentData` is `abi.encode(bytes32 recipientCommitment)` and must hash to the clone's committed
///      `intentHash`.
contract DepositSIPA is SIPABase {
  /// @param pool Deposit pool every clone of this implementation settles into.
  /// @param fee Relayer fee each sweep pays out of the deposited balance.
  constructor(IDepositPool pool, uint256 fee) SIPABase(pool, fee) {}

  /// @inheritdoc SIPABase
  function INTENT() external pure override returns (Intent) {
    return Intent.Deposit;
  }

  /// @dev Takes no token action and routes a zero fee, so the base bridges the whole balance to the decoded
  ///      recipient and the pool takes the relayer's cut out of it.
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
