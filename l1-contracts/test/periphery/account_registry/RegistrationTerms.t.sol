// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {RegistrationTerms} from "@periphery/RegistrationTerms.sol";
import {DomainAuth, IAccountRegistry} from "@periphery/interfaces/IAccountRegistry.sol";
import {FeeWaiver} from "@periphery/interfaces/IRegistrationTerms.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20 as IERC20OZ} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Errors} from "@periphery/Errors.sol";

contract RegistrationTermsTest is RegistrationTestBase {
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

  function _terms(IAccountRegistry registry, address implementation, IERC20OZ feeToken, address beneficiary)
    internal
    returns (RegistrationTerms)
  {
    return new RegistrationTerms(registry, implementation, feeToken, REGISTRATION_MIN, REGISTRATION_FEE, beneficiary);
  }

  function test_constructorRevertsOnZeroRegistry() external {
    vm.expectRevert(Errors.RegistrationTerms__ZeroRegistry.selector);
    _terms(IAccountRegistry(address(0)), registrationSIPAImplementation, IERC20OZ(address(underlying)), FEE_BENEFICIARY);
  }

  function test_constructorRevertsOnZeroSIPAImplementation() external {
    vm.expectRevert(Errors.RegistrationTerms__ZeroSIPAImplementation.selector);
    _terms(IAccountRegistry(address(accountRegistry)), address(0), IERC20OZ(address(underlying)), FEE_BENEFICIARY);
  }

  function test_constructorRevertsOnZeroFeeToken() external {
    vm.expectRevert(Errors.RegistrationTerms__ZeroFeeToken.selector);
    _terms(
      IAccountRegistry(address(accountRegistry)), registrationSIPAImplementation, IERC20OZ(address(0)), FEE_BENEFICIARY
    );
  }

  function test_constructorRevertsOnZeroBeneficiary() external {
    vm.expectRevert(Errors.RegistrationTerms__ZeroBeneficiary.selector);
    _terms(
      IAccountRegistry(address(accountRegistry)),
      registrationSIPAImplementation,
      IERC20OZ(address(underlying)),
      address(0)
    );
  }

  function test_seedsBeneficiaryAndPolicy() external view {
    assertGt(REGISTRATION_FEE, 0);
    assertEq(registrationTerms.BENEFICIARY(), FEE_BENEFICIARY);
    assertEq(registrationTerms.REGISTRATION_MIN(), REGISTRATION_MIN);
    assertEq(registrationTerms.REGISTRATION_FEE(), REGISTRATION_FEE);
    assertEq(address(registrationTerms.FEE_TOKEN()), address(underlying));
    assertEq(registrationTerms.REGISTRATION_SIPA_IMPLEMENTATION(), registrationSIPAImplementation);
    assertEq(address(registrationTerms.REGISTRY()), address(accountRegistry));
  }

  function test_registerRejectsNonSIPACaller() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationTerms__CallerNotSIPA.selector, address(this)));
    registrationTerms.register(address(underlying), DEPOSIT, registrationData, _proofs(registrationData));
  }

  function test_writeRegistrationRejectsNonTermsCaller() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__CallerNotRegistrationTerms.selector, address(this)));
    accountRegistry.writeRegistration(registrationData, consent, auth);
  }

  function test_wrongFeeTokenReverts() external {
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployRegistrationSIPA(registrationData);
    other.mint(address(sipa), DEPOSIT);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.RegistrationTerms__FeeTokenMismatch.selector, address(other), address(underlying))
    );
    sipa.sweep(address(other), relayer, address(depositSubsidyManager), registrationData, _proofs(registrationData));
  }

  function test_belowFloorReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    uint256 amount = REGISTRATION_MIN + REGISTRATION_FEE - 1;
    SIPABase sipa = _deployAndFund(registrationData, amount);

    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.RegistrationTerms__BalanceBelowFloor.selector, amount, REGISTRATION_MIN + REGISTRATION_FEE
      )
    );
    _sweepRegistration(
      sipa,
      registrationData,
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noWaiver()
    );
  }

  function test_unallowlistedBeneficiaryIdReverts() external {
    AccountRegistry.RegistrationRecord memory r = _record(NAME_HASH, defaultOwner);
    r.beneficiaryId = 999;
    bytes memory registrationData = abi.encode(r);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationTerms__BeneficiaryNotAllowlisted.selector, uint256(999)));
    _sweepRegistration(
      sipa,
      registrationData,
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noWaiver()
    );
  }

  function test_unallowlistedBeneficiaryIdRevertsWithWaiver() external {
    AccountRegistry.RegistrationRecord memory r = _record(NAME_HASH, defaultOwner);
    r.beneficiaryId = 999;
    bytes memory registrationData = abi.encode(r);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationTerms__BeneficiaryNotAllowlisted.selector, uint256(999)));
    _sweepRegistration(
      sipa,
      registrationData,
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _waiver(NAME_HASH, defaultOwner, nextNonce++, _deadline())
    );
  }

  function test_recordPinnedToOtherTermsReverts() external {
    address otherTerms = makeAddr("otherTerms");
    AccountRegistry.RegistrationRecord memory r = _record(NAME_HASH, defaultOwner);
    r.terms = otherTerms;
    bytes memory registrationData = abi.encode(r);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationTerms__TermsMismatch.selector, otherTerms));
    _sweepRegistration(
      sipa,
      registrationData,
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noWaiver()
    );
  }

  function test_termsSwapInvalidatesInFlightSIPA() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    RegistrationTerms newTerms = _terms(
      IAccountRegistry(address(accountRegistry)),
      registrationSIPAImplementation,
      IERC20OZ(address(underlying)),
      FEE_BENEFICIARY
    );
    vm.prank(regDomainOwner);
    accountRegistry.setRegistrationTerms(address(newTerms));

    vm.expectRevert(
      abi.encodeWithSelector(Errors.RegistrationTerms__TermsMismatch.selector, address(registrationTerms))
    );
    _sweepRegistration(
      sipa,
      registrationData,
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noWaiver()
    );
  }
}
