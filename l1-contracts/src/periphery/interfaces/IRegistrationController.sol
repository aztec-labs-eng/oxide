// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAccountRegistry} from "./IAccountRegistry.sol";

/// @notice Registration by deposit: the caller (an owner 4337 account) pays the registration fee in the fee token
///         and bridges the remainder to L2 in one call, with the UserOp signature that authorized the call acting
///         as the owner's consent.
interface IRegistrationController {
  /// @notice Registers `record` for the caller and deposits `amount - REGISTRATION_FEE` to
  ///         `record.recipientCommitment` through the deposit pool. The caller must have approved this contract
  ///         for `amount` of the fee token.
  /// @param amount Total fee-token amount to pull from the caller: the registration fee plus the bridged remainder.
  ///        Must be at least `REGISTRATION_MIN + REGISTRATION_FEE`.
  function registerAndDeposit(
    uint256 amount,
    IAccountRegistry.RegistrationRecord calldata record,
    IAccountRegistry.DomainAuth calldata domainAuth
  ) external;

  /// @notice Re-points the registration fee destination. Only the registry's domain owner.
  function setFeeRecipient(address recipient) external;

  function feeRecipient() external view returns (address);
}
