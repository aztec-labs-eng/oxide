// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {CompatibleRegistrationController} from "@periphery/CompatibleRegistrationController.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {SignedTerms} from "@periphery/interfaces/IRegistrationController.sol";
import {Errors} from "@periphery/Errors.sol";

contract CompatibleRegistrationControllerTest is RegistrationTestBase {
  CompatibleRegistrationController internal compatible;
  SIPAFactory internal nextFactory;

  function _switch() internal {
    nextFactory = new SIPAFactory(address(this));
    nextFactory.bless(address(registrationSIPAImplementation));
    compatible = new CompatibleRegistrationController(registrationController, nextFactory);
    vm.prank(OWNER);
    nameRegistry.updateRegistrationController(address(compatible));
  }

  function _legacyProofs(bytes memory data, address sipa, SignedTerms memory terms)
    internal
    view
    returns (bytes memory)
  {
    (, bytes32 digest) = _consentDigest(data, nameRegistry.accountMetadataRegistry(), sipa);
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(bootstrapKey, digest);
    return abi.encode(
      abi.encodePacked(r, s, v),
      _domainAuth(NAME_HASH, defaultOwner, 555, block.timestamp + 1 days),
      terms,
      defaultR1Install
    );
  }

  function _legacyDeposit(bool fundAfter) internal {
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployRegistrationSIPA(data);
    bytes memory proofs = _legacyProofs(data, address(sipa), _noTerms());
    if (!fundAfter) underlying.mint(address(sipa), 100 ether);
    _switch();
    if (fundAfter) underlying.mint(address(sipa), 100 ether);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertEq(nameRegistry.nameOf(defaultOwner), NAME_HASH);
    assertGt(defaultOwner.code.length, 0);
    assertEq(address(compatible.ACCOUNT_FACTORY()), address(accountFactory));
  }

  function test_fundedLegacyRegistrationSurvivesControllerSwitch() external {
    _legacyDeposit(false);
  }

  function test_legacyAddressFundedAfterSwitchStillRegisters() external {
    _legacyDeposit(true);
  }

  function test_newFactoryRetainsCurrentConsentProtocol() external {
    _switch();
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = SIPABase(
      nextFactory.deploySIPA(
        address(registrationSIPAImplementation), keccak256(data), regRecovery, ROLLUP_VERSION, true
      )
    );
    underlying.mint(address(sipa), 100 ether);
    _sweepRegistration(
      sipa,
      data,
      _consentSigAt(bootstrapKey, data, address(sipa)),
      _domainAuth(NAME_HASH, defaultOwner, 1, block.timestamp + 1 days),
      _noTerms()
    );
    assertEq(nameRegistry.nameOf(defaultOwner), NAME_HASH);
  }

  function test_legacySignedTermsKeepTheirOriginalDomain() external {
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(data, 100 ether);
    SignedTerms memory terms =
      _signedTerms(NAME_HASH, defaultOwner, REGISTRATION_FEE, REGISTRATION_MIN, 42, block.timestamp + 1 days);
    bytes memory proofs = _legacyProofs(data, address(sipa), terms);
    _switch();
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertTrue(compatible.usedTermsNonces(42));
  }

  function test_legacyConsumedTermsCannotBeReplayed() external {
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(data, 100 ether);
    SignedTerms memory terms =
      _signedTerms(NAME_HASH, defaultOwner, REGISTRATION_FEE, REGISTRATION_MIN, 42, block.timestamp + 1 days);
    bytes memory proofs = _legacyProofs(data, address(sipa), terms);
    vm.mockCall(
      address(registrationController),
      abi.encodeWithSignature("usedTermsNonces(uint256)", uint256(42)),
      abi.encode(true)
    );
    _switch();
    vm.expectRevert(Errors.RegistrationController__TermsNonceAlreadyUsed.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
  }

  function test_legacyConsentCannotMoveToAnotherSipa() external {
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(data, 100 ether);
    bytes memory proofs = _legacyProofs(data, address(123), _noTerms());
    _switch();
    vm.expectRevert();
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertEq(nameRegistry.nameOf(defaultOwner), bytes32(0));
  }
}
