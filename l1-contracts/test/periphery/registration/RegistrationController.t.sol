// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {INamePortal} from "@periphery/interfaces/INamePortal.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {SIPAIntent} from "@periphery/interfaces/ISIPAIntent.sol";
import {IDepositSubsidyManager} from "@periphery/interfaces/IDepositSubsidyManager.sol";
import {IERC20 as IERC20OZ} from "@oz/token/ERC20/IERC20.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Unit tests for the controller's policy: fee token, floor, beneficiary allowlist, signed terms, SIPA
///         authentication, and the controller gates on both registries. End-to-end behaviour lives in `Register.t.sol`.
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

  /// @dev Only a genuine registration SIPA registers, so a NameClaim is never consumed without a funded deposit.
  function test_registerRejectsNonSIPACaller() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    bytes memory proofs = _proofs(registrationData);
    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationController__CallerNotSIPA.selector, address(this)));
    registrationController.register(address(underlying), DEPOSIT, registrationData, proofs);
  }

  function test_claimForRejectsNonControllerCaller() external {
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    vm.expectRevert(
      abi.encodeWithSelector(Errors.NameRegistry__CallerNotRegistrationController.selector, address(this))
    );
    nameRegistry.claimName(NAME_HASH, defaultOwner, auth);
  }

  function test_setRecordRejectsNonControllerNonUserCaller() external {
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountMetadataRegistry__Unauthorized.selector, address(this), defaultOwner)
    );
    metadataRegistry.setUserRecord(
      defaultOwner, _record(AccountMetadataRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION)
    );
  }

  // ── fee token ──

  function test_wrongFeeTokenReverts() external {
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployRegistrationSIPA(registrationData);
    other.mint(address(sipa), DEPOSIT);
    bytes memory proofs = _proofs(registrationData);

    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.RegistrationController__FeeTokenMismatch.selector, address(other), address(underlying)
      )
    );
    sipa.sweep(address(other), relayer, address(depositSubsidyManager), registrationData, proofs);
  }

  // ── floor ──

  function test_belowFloorReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    uint256 amount = REGISTRATION_MIN + REGISTRATION_FEE - 1;
    SIPABase sipa = _deployAndFund(registrationData, amount);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.RegistrationController__BalanceBelowFloor.selector, amount, REGISTRATION_MIN + REGISTRATION_FEE
      )
    );
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  // ── beneficiary allowlist ──

  function test_constructorRejectsZeroNamePortal() external {
    vm.expectRevert(Errors.RegistrationController__ZeroNamePortal.selector);
    new RegistrationController(
      INameRegistry(address(nameRegistry)),
      sipaFactory,
      accountFactory,
      INamePortal(address(0)),
      IERC20(address(underlying)),
      REGISTRATION_MIN,
      REGISTRATION_FEE,
      FEE_BENEFICIARY
    );
  }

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
    uint256 badId = 999;
    bytes memory registrationData = _registrationDataFull(
      NAME_HASH,
      defaultOwner,
      AccountMetadataRegistry.K1Point(G_X, G_Y),
      L2_ADDRESS,
      resolverOperatorAddr,
      ROLLUP_VERSION,
      badId,
      NAME_PORTAL_RECIPIENT
    );
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationController__BeneficiaryNotAllowlisted.selector, badId));
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  function test_feeRoutesToAllowlistedBeneficiary() external {
    address funder2 = makeAddr("funder2");
    vm.prank(regDomainOwner);
    uint256 id = registrationController.addBeneficiary(funder2);

    bytes memory registrationData = _registrationDataFull(
      NAME_HASH,
      defaultOwner,
      AccountMetadataRegistry.K1Point(G_X, G_Y),
      L2_ADDRESS,
      resolverOperatorAddr,
      ROLLUP_VERSION,
      id,
      NAME_PORTAL_RECIPIENT
    );
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    _sweepRegistration(
      sipa,
      registrationData,
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noTerms()
    );

    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(funder2), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
  }

  /// @dev The subsidy prices a sweep by the intent the swept SIPA declares, and a registration is several times a
  ///      bridge. A registration clone that declared `Deposit` would be quoted the cheapest-sweep row and go
  ///      unsubsidized, so the declaration is asserted on the call the Pool actually makes.
  function test_registrationSweepIsQuotedAsARegistration() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    vm.expectCall(
      address(depositSubsidyManager),
      abi.encodeCall(
        IDepositSubsidyManager.depositSubsidy,
        (address(portal), IERC20OZ(address(underlying)), feeStore.depositFee(underlying), SIPAIntent.Registration)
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
}
