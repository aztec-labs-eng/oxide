// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Errors} from "@periphery/Errors.sol";
import {OxideAccount} from "@periphery/OxideAccount.sol";

/// @notice Unit tests for the controller's policy: fee token, floor, beneficiary allowlist, signed terms, SIPA
///         authentication, and the controller gates on both registries. End-to-end behaviour lives in `Register.t.sol`.
contract RegistrationControllerTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;
  // secp256r1 group order, for generating a valid r1 auth key.
  uint256 internal constant P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551;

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
      badId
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

    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(funder2), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
  }

  // ── the owner's messaging binding ──

  /// @dev The wallet pins this digest as a literal and reads the slot through `getAccountData`, so a drift in either
  ///      preimage writes the binding somewhere nothing looks. Pinned on both sides rather than derived on one.
  function test_xmtpKvKeyIsPinned() external view {
    assertEq(
      registrationController.XMTP_KV_KEY(),
      0xa2684cf36ba4706c4ba1942d74b2fc793bfe7e67efe35bbf7651f96ada8afe26,
      "XMTP_KV_KEY drifted from the wallet's pinned slot"
    );
    assertEq(registrationController.XMTP_KV_KEY(), XMTP_KV_KEY, "fixture out of step with the controller");
  }

  /// @dev The stored value is the only thing that decides. `handleOps` swallows a failed call phase, so without this
  ///      postcondition a registration would settle with an account that has no messaging binding.
  function test_forgedBindingSignatureReverts() external {
    (, uint256 attackerKey) = makeAddrAndKey("bindingAttacker");
    (SIPABase sipa, bytes memory registrationData, bytes memory consent, DomainAuth memory auth) = _bindingFixture();
    bytes memory bindingOpSig = _bindingOpSig(attackerKey, defaultOwner, XMTP_BINDING);

    vm.expectRevert(Errors.RegistrationController__BindingNotStored.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms(), bindingOpSig);
  }

  /// @dev A relayer that simply drops the signature from the uncommitted proofs cannot quietly register an account
  ///      with no binding: the write does not land, and the sweep reverts.
  function test_droppedBindingSignatureReverts() external {
    (SIPABase sipa, bytes memory registrationData, bytes memory consent, DomainAuth memory auth) = _bindingFixture();

    vm.expectRevert(Errors.RegistrationController__BindingNotStored.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms(), "");
  }

  /// @dev A signature harvested from another owner's registration does not authorize this one: the op the controller
  ///      builds names this account, so the recovered signer is not its bootstrap key.
  function test_bindingSignatureForAnotherAccountReverts() external {
    (SIPABase sipa, bytes memory registrationData, bytes memory consent, DomainAuth memory auth) = _bindingFixture();
    address otherAccount = _ownerOf(uint256(keccak256("otherBootstrap")));
    bytes memory bindingOpSig = _bindingOpSig(bootstrapKey, otherAccount, XMTP_BINDING);

    vm.expectRevert(Errors.RegistrationController__BindingNotStored.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms(), bindingOpSig);
  }

  /// @dev The value comes from the committed record, never from the proofs, so a signature over some other value
  ///      cannot redirect the write — it just fails.
  function test_bindingSignatureOverOtherValueReverts() external {
    (SIPABase sipa, bytes memory registrationData, bytes memory consent, DomainAuth memory auth) = _bindingFixture();
    bytes memory bindingOpSig = _bindingOpSig(bootstrapKey, defaultOwner, "other-binding");

    vm.expectRevert(Errors.RegistrationController__BindingNotStored.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms(), bindingOpSig);
  }

  /// @dev Installing an r1 key retires the bootstrap key for good (`_rawSignatureValidation` stops consulting it), so
  ///      an account that already holds one cannot have its binding written this way and the registration reverts.
  function test_bindingRevertsOnceAccountHasR1Key() external {
    accountFactory.deploy(bootstrap);
    (uint256 qx, uint256 qy) = vm.publicKeyP256(uint256(keccak256("binding-r1-key")) % P256_N);
    vm.prank(ENTRYPOINT);
    OxideAccount(payable(defaultOwner)).addAuthKey(OxideAccount.R1Key(bytes32(qx), bytes32(qy)), "passkey");

    (SIPABase sipa, bytes memory registrationData, bytes memory consent, DomainAuth memory auth) = _bindingFixture();
    bytes memory bindingOpSig = _bindingOpSig(bootstrapKey, defaultOwner, XMTP_BINDING);

    vm.expectRevert(Errors.RegistrationController__BindingNotStored.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms(), bindingOpSig);
  }

  /// @dev A record committing to no binding asks for no write, and needs no op signature.
  function test_emptyBindingSkipsTheUserOp() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    _sweepRegistration(
      sipa,
      registrationData,
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noTerms()
    );

    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(_storedBinding(defaultOwner), "");
    assertEq(entryPoint.getNonce(defaultOwner, 0), 0, "no op submitted");
  }

  /// @dev A funded registration committing to `XMTP_BINDING`, with everything but the binding signature settled.
  function _bindingFixture()
    internal
    returns (SIPABase sipa, bytes memory registrationData, bytes memory consent, DomainAuth memory auth)
  {
    registrationData = _registrationData(NAME_HASH, defaultOwner, XMTP_BINDING);
    sipa = _deployAndFund(registrationData, DEPOSIT);
    consent = _consentSig(bootstrapKey, registrationData);
    auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
  }
}
