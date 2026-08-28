// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The `RegistrationController` a `Pool` trusts. A registration SIPA reads it from its own deposit pool to
///         find the controller to register through, so the fee approval only ever reaches the controller that pool
///         binds. `Pool` satisfies this through its `REGISTRATION_CONTROLLER` public immutable getter.
interface IPoolRegistrationController {
  function REGISTRATION_CONTROLLER() external view returns (address);
}
