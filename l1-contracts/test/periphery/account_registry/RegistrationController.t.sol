// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Unit tests for the controller seam: the registry's record-write only accepts the blessed controller, and
///         the stub controller accepts every caller and charges nothing. The payment policy (fee token, floor,
///         beneficiary allowlist, operator-signed terms, funded-SIPA authentication) is the implementing
///         controller's. The end-to-end registration behaviour lives in `Register.t.sol`.
contract RegistrationControllerTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  function _deadline() internal view returns (uint256) {
    return block.timestamp + 1 days;
  }

  function _proofs(bytes memory registrationData) internal returns (bytes memory) {
    return _regProofs(
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noWaiver()
    );
  }

  // ── the stub accepts any caller ──

  /// @dev The stub does not authenticate the caller: a direct `register` still writes the record through the
  ///      registry, whose consent + NameClaim verification is the remaining (and sufficient) forgery barrier.
  function test_stubRegistersForAnyCaller() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    registrationController.register(address(underlying), DEPOSIT, registrationData, _proofs(registrationData));
    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
  }

  /// @dev The registry's record-write is gated on the blessed controller; nothing else may write a registration.
  function test_writeRegistrationRejectsNonTermsCaller() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__CallerNotRegistrationController.selector, address(this))
    );
    accountRegistry.writeRegistration(registrationData, consent, auth);
  }
}
