// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {SignedTerms} from "@periphery/interfaces/IRegistrationController.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {Errors} from "@periphery/Errors.sol";

contract LegacyRegistrationTest is RegistrationTestBase {
  function _rotate() internal returns (RegistrationController next) {
    sipaFactory = new SIPAFactory(OWNER);
    next = _deployController(100 ether, 10 ether, makeAddr("newBeneficiary"));
    vm.startPrank(OWNER);
    next.addLegacyRegistrationController(registrationController);
    nameRegistry.updateRegistrationController(address(next));
    vm.stopPrank();
  }

  function test_fundedLegacyRegistrationKeepsItsScheduleAndBeneficiary() public {
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(data, REGISTRATION_MIN + REGISTRATION_FEE);
    bytes memory consent = _consentSig(bootstrapKey, data);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    _rotate();
    _sweepRegistration(sipa, data, consent, auth, _noTerms());
    assertEq(nameRegistry.nameOf(defaultOwner), NAME_HASH);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_legacySignedTermsKeepTheirDomain() public {
    uint256 fee = REGISTRATION_FEE;
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(data, fee + 1 ether);
    bytes memory consent = _consentSig(bootstrapKey, data);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    SignedTerms memory terms = _signedTerms(NAME_HASH, defaultOwner, fee, 1 ether, 123, block.timestamp + 1 days);
    RegistrationController next = _rotate();
    _sweepRegistration(sipa, data, consent, auth, terms);
    assertTrue(next.usedLegacyTermsNonces(address(registrationController), 123));
    assertFalse(next.usedTermsNonces(123));
  }

  function test_rejectsTermsNonceUsedBeforeRotation() public {
    bytes memory firstData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase first = _deployAndFund(firstData, REGISTRATION_MIN + REGISTRATION_FEE);
    _sweepRegistration(
      first,
      firstData,
      _consentSig(bootstrapKey, firstData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days),
      _signedTerms(NAME_HASH, defaultOwner, REGISTRATION_FEE, REGISTRATION_MIN, 123, block.timestamp + 1 days)
    );
    bytes32 otherName = keccak256("other");
    uint256 otherKey = 12_345;
    address otherOwner = _ownerOf(otherKey);
    bytes memory data = _registrationData(otherName, otherOwner);
    SIPABase sipa = _deployAndFund(data, REGISTRATION_MIN + REGISTRATION_FEE);
    bytes memory consent = _consentSig(otherKey, data);
    DomainAuth memory auth = _domainAuth(otherName, otherOwner, nextNonce++, block.timestamp + 1 days);
    SignedTerms memory terms =
      _signedTerms(otherName, otherOwner, REGISTRATION_FEE, REGISTRATION_MIN, 123, block.timestamp + 1 days);
    bytes memory proofs = _regProofs(vm.addr(otherKey), consent, auth, terms, _r1Install(otherKey, otherOwner));
    _rotate();
    vm.expectRevert(Errors.RegistrationController__TermsNonceAlreadyUsed.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
  }

  function test_onlyRegistryOwnerCanTrustLegacyController() public {
    sipaFactory = new SIPAFactory(OWNER);
    RegistrationController next = _deployController(REGISTRATION_MIN, REGISTRATION_FEE, FEE_BENEFICIARY);
    vm.expectRevert(Errors.MetadataUpdate__NotRegistryOwner.selector);
    next.addLegacyRegistrationController(registrationController);
  }

  function test_secondPreservingRotationRejectsInheritedRegistrations() public {
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(data, REGISTRATION_MIN + REGISTRATION_FEE);
    bytes memory consent = _consentSig(bootstrapKey, data);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    RegistrationController previous = _rotate();

    sipaFactory = new SIPAFactory(OWNER);
    RegistrationController next = _deployController(200 ether, 20 ether, makeAddr("thirdBeneficiary"));
    vm.prank(OWNER);
    vm.expectRevert(Errors.MetadataUpdate__IncompatibleLegacyController.selector);
    next.addLegacyRegistrationController(previous);

    assertEq(nameRegistry.registrationController(), address(previous));
    assertFalse(next.trustedLegacyFactory(previous.SIPA_FACTORY()));
    vm.expectRevert();
    next.legacyRegistrationControllers(0);
    _sweepRegistration(sipa, data, consent, auth, _noTerms());
    assertEq(nameRegistry.nameOf(defaultOwner), NAME_HASH);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_secondPreservingRotationKeepsConsumedLegacyNonceProtected() public {
    bytes memory firstData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase first = _deployAndFund(firstData, REGISTRATION_MIN + REGISTRATION_FEE);
    bytes memory firstConsent = _consentSig(bootstrapKey, firstData);
    bytes32 otherName = keccak256("other");
    uint256 otherKey = 12_345;
    address otherOwner = _ownerOf(otherKey);
    bytes memory data = _registrationData(otherName, otherOwner);
    SIPABase sipa = _deployAndFund(data, REGISTRATION_MIN + REGISTRATION_FEE);
    bytes memory consent = _consentSig(otherKey, data);
    DomainAuth memory auth = _domainAuth(otherName, otherOwner, nextNonce++, block.timestamp + 1 days);
    SignedTerms memory terms =
      _signedTerms(otherName, otherOwner, REGISTRATION_FEE, REGISTRATION_MIN, 123, block.timestamp + 1 days);
    bytes memory proofs = _regProofs(vm.addr(otherKey), consent, auth, terms, _r1Install(otherKey, otherOwner));
    RegistrationController previous = _rotate();
    _sweepRegistration(
      first,
      firstData,
      firstConsent,
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days),
      _signedTerms(NAME_HASH, defaultOwner, REGISTRATION_FEE, REGISTRATION_MIN, 123, block.timestamp + 1 days)
    );
    assertTrue(previous.usedLegacyTermsNonces(address(registrationController), 123));
    assertFalse(registrationController.usedTermsNonces(123));

    sipaFactory = new SIPAFactory(OWNER);
    RegistrationController next = _deployController(200 ether, 20 ether, makeAddr("thirdBeneficiary"));
    vm.prank(OWNER);
    vm.expectRevert(Errors.MetadataUpdate__IncompatibleLegacyController.selector);
    next.addLegacyRegistrationController(previous);

    vm.expectRevert(Errors.RegistrationController__TermsNonceAlreadyUsed.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertEq(underlying.balanceOf(address(sipa)), REGISTRATION_MIN + REGISTRATION_FEE);
    assertEq(nameRegistry.nameOf(otherOwner), bytes32(0));
  }

  function test_secondRotationCanRetireInheritedRegistrations() public {
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(data, REGISTRATION_MIN + REGISTRATION_FEE);
    bytes memory consent = _consentSig(bootstrapKey, data);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    _rotate();

    sipaFactory = new SIPAFactory(OWNER);
    RegistrationController next = _deployController(200 ether, 20 ether, makeAddr("thirdBeneficiary"));
    _setController(address(next));

    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationController__CallerNotSIPA.selector, address(sipa)));
    _sweepRegistration(sipa, data, consent, auth, _noTerms());
    assertEq(nameRegistry.registrationController(), address(next));
    assertEq(underlying.balanceOf(address(sipa)), REGISTRATION_MIN + REGISTRATION_FEE);
  }
}
