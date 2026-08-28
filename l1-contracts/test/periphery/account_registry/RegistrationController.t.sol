// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {SIPAV1ResolutionProfile} from "@periphery/SIPAV1ResolutionProfile.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Unit tests for the payment-policy split: the controller owns the fee token, floor, beneficiary
///         allowlist, and signed terms and authenticates the funded SIPA; the registry's record-write only accepts the
///         blessed controller address. The end-to-end registration behaviour lives in `Register.t.sol`.
contract RegistrationControllerTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  function _deadline() internal view returns (uint256) {
    return block.timestamp + 1 days;
  }

  function _proofs(bytes memory registrationData) internal returns (bytes memory) {
    return _regProofs(
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noTerms()
    );
  }

  // ── caller authentication ──

  /// @dev The controller registers only for a genuine registration SIPA, so a name is never claimed (and the
  ///      NameClaim never consumed) without a real funded deposit. A direct caller is not one.
  function test_registerRejectsNonSIPACaller() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationController__CallerNotSIPA.selector, address(this)));
    registrationController.register(address(underlying), DEPOSIT, registrationData, _proofs(registrationData));
  }

  /// @dev The registry's record-write is gated on the blessed controller address; nothing else may write a
  ///      registration.
  function test_registerUserRejectsNonControllerCaller() external {
    bytes memory recordData = _recordData(NAME_HASH, defaultOwner);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__CallerNotRegistrationController.selector, address(this))
    );
    accountRegistry.registerUser(recordData, auth);
  }

  // ── fee token ──

  function test_wrongFeeTokenReverts() external {
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployRegistrationSIPA(registrationData);
    other.mint(address(sipa), DEPOSIT);

    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.RegistrationController__FeeTokenMismatch.selector, address(other), address(underlying)
      )
    );
    sipa.sweep(address(other), relayer, address(depositSubsidyManager), registrationData, _proofs(registrationData));
  }

  // ── floor ──

  function test_belowFloorReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    uint256 amount = REGISTRATION_MIN + REGISTRATION_FEE - 1; // one wei short of MIN + FEE
    SIPABase sipa = _deployAndFund(registrationData, amount);

    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.RegistrationController__BalanceBelowFloor.selector, amount, REGISTRATION_MIN + REGISTRATION_FEE
      )
    );
    _sweepRegistration(
      sipa,
      registrationData,
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noTerms()
    );
  }

  // ── beneficiary allowlist ──

  function test_seedsInitialBeneficiaryAsIdZero() external view {
    assertEq(registrationController.beneficiaries(0), FEE_BENEFICIARY);
    assertEq(registrationController.nextBeneficiaryId(), 1);
  }

  function test_addBeneficiaryAssignsSequentialIds() external {
    address funder2 = makeAddr("funder2");
    vm.prank(regDomainOwner);
    uint256 id = registrationController.addBeneficiary(funder2);
    assertEq(id, 1);
    assertEq(registrationController.beneficiaries(1), funder2);
    assertEq(registrationController.nextBeneficiaryId(), 2);
  }

  function test_addBeneficiaryRejectsZeroAddress() external {
    vm.prank(regDomainOwner);
    vm.expectRevert(Errors.RegistrationController__ZeroBeneficiary.selector);
    registrationController.addBeneficiary(address(0));
  }

  function test_unallowlistedBeneficiaryReverts() external {
    uint256 badId = 999; // never added
    bytes memory registrationData = _registrationDataFull(
      NAME_HASH,
      defaultOwner,
      SIPAV1ResolutionProfile.K1Point(G_X, G_Y),
      L2_ADDRESS,
      resolverOperatorAddr,
      ROLLUP_VERSION,
      badId
    );
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationController__BeneficiaryNotAllowlisted.selector, badId));
    _sweepRegistration(
      sipa,
      registrationData,
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noTerms()
    );
  }

  function test_feeRoutesToAllowlistedBeneficiary() external {
    address funder2 = makeAddr("funder2");
    vm.prank(regDomainOwner);
    uint256 id = registrationController.addBeneficiary(funder2);

    bytes memory registrationData = _registrationDataFull(
      NAME_HASH,
      defaultOwner,
      SIPAV1ResolutionProfile.K1Point(G_X, G_Y),
      L2_ADDRESS,
      resolverOperatorAddr,
      ROLLUP_VERSION,
      id
    );
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    _sweepRegistration(
      sipa,
      registrationData,
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noTerms()
    );

    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(funder2), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
  }
}
