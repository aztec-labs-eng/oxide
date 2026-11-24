// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";
import {RegistrationSIPA} from "@periphery/RegistrationSIPA.sol";
import {RegistrationSIPAFactory} from "@periphery/RegistrationSIPAFactory.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {INameRegistry, DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {SignedTerms} from "@periphery/interfaces/IRegistrationController.sol";
import {R1Install} from "@periphery/RegistrationSIPATypes.sol";
import {Errors} from "@periphery/Errors.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {REGISTRATION_SWEEP_TIP} from "@test/helpers/ForwardingTableFixture.sol";

contract ControllerRotationTest is RegistrationTestBase {
  uint256 internal constant NEXT_MIN = 200 ether;
  uint256 internal constant NEXT_FEE = 20 ether;
  address internal nextFunder = makeAddr("nextFunder");

  function _rotate() internal returns (RegistrationController next) {
    return _rotate(NEXT_MIN, NEXT_FEE, false);
  }

  function _rotate(uint256 registrationMin, uint256 registrationFee, bool keepTheOldFactory)
    internal
    returns (RegistrationController next)
  {
    address oldFactory = address(registrationSIPAFactory);
    registrationSIPAFactory =
      new RegistrationSIPAFactory(accountFactory, INameRegistry(address(nameRegistry)), namePortal, forwardingTable);
    registrationSIPAImplementation = RegistrationSIPA(registrationSIPAFactory.IMPLEMENTATION());
    next = _deployController(registrationMin, registrationFee);
    IForwardingTable.FactoryFees[] memory fees = new IForwardingTable.FactoryFees[](1);
    fees[0] = IForwardingTable.FactoryFees({
      sipaFactory: address(registrationSIPAFactory), beneficiaryFee: 0, sweepTip: REGISTRATION_SWEEP_TIP
    });
    vm.startPrank(OWNER);
    if (keepTheOldFactory) {
      next.setRegistrationFactory(oldFactory, true);
    }
    forwardingTable.addFactories(address(underlying), fees);
    nameRegistry.updateRegistrationController(address(next));
    vm.stopPrank();
  }

  function test_rotationRetiresFundedRegistrationsOfThePreviousFactory() public {
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(data, REGISTRATION_MIN + REGISTRATION_FEE);
    bytes memory consent = _consentSig(bootstrapKey, data);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    RegistrationController next = _rotate();

    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationController__CallerNotSIPA.selector, address(sipa)));
    _sweepRegistration(sipa, data, consent, auth, _noTerms());
    assertEq(nameRegistry.registrationController(), address(next));
    assertEq(nameRegistry.nameOf(defaultOwner), bytes32(0));
    assertEq(underlying.balanceOf(address(sipa)), REGISTRATION_MIN + REGISTRATION_FEE);
  }

  function test_claimedNameSurvivesRotationAndCannotBeReclaimed() public {
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(data, REGISTRATION_MIN + REGISTRATION_FEE);
    _sweepRegistration(
      sipa,
      data,
      _consentSig(bootstrapKey, data),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days),
      _noTerms()
    );
    _rotate();
    assertEq(nameRegistry.nameOf(defaultOwner), NAME_HASH);
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);

    uint256 otherKey = 12_345;
    address otherOwner = _ownerOf(otherKey);
    bytes memory otherData = _registrationDataFor(NEXT_FEE, NAME_HASH, otherOwner);
    SIPABase otherSipa = _deployAndFund(otherData, NEXT_MIN + NEXT_FEE);
    bytes memory otherConsent = _consentSig(otherKey, otherData);
    DomainAuth memory otherAuth = _domainAuth(NAME_HASH, otherOwner, nextNonce++, block.timestamp + 1 days);
    R1Install memory otherR1 = _r1Install(otherKey, otherOwner);
    bytes memory proofs = _regProofs(vm.addr(otherKey), otherConsent, otherAuth, _noTerms(), otherR1);

    vm.expectRevert(Errors.NameRegistry__NameAlreadyRegistered.selector);
    otherSipa.sweep(address(underlying), relayer, otherData, proofs);
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(address(otherSipa)), NEXT_MIN + NEXT_FEE);
  }

  function test_aPendingSIPAOfAnAllowedOldFactoryPaysTheNewFunderAfterTheRotation() public {
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(data, REGISTRATION_MIN + REGISTRATION_FEE);
    bytes memory consent = _consentSig(bootstrapKey, data);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    _rotate(REGISTRATION_MIN, REGISTRATION_FEE, true);
    vm.prank(OWNER);
    forwardingTable.setBeneficiary(nextFunder);

    _sweepRegistration(sipa, data, consent, auth, _noTerms());
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(nextFunder), REGISTRATION_FUNDER_CUT);
    assertEq(underlying.balanceOf(TABLE_BENEFICIARY), 0);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_aNewFeeRejectsAPendingSIPAOfAnAllowedOldFactoryUntilTheDomainOwnerSignsItsFee() public {
    bytes memory data = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(data, REGISTRATION_MIN + REGISTRATION_FEE);
    bytes memory consent = _consentSig(bootstrapKey, data);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    registrationController = _rotate(REGISTRATION_MIN, NEXT_FEE, true);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.RegistrationController__FeeMismatch.selector, REGISTRATION_FEE, NEXT_FEE)
    );
    _sweepRegistration(sipa, data, consent, auth, _noTerms());
    assertEq(underlying.balanceOf(address(sipa)), REGISTRATION_MIN + REGISTRATION_FEE);

    SignedTerms memory terms =
      _signedTerms(NAME_HASH, defaultOwner, REGISTRATION_FEE, REGISTRATION_MIN, nextNonce++, block.timestamp + 1 days);
    _sweepRegistration(sipa, data, consent, auth, terms);
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }
}
