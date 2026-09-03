// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {NameRegistry} from "@periphery/NameRegistry.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {SignedTerms} from "@periphery/interfaces/IRegistrationController.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice End-to-end registration-intent tests over the real Pool + Portal rail: happy path, the SIPA's commitment to
///         the record, consent, front-running, the fee/floor/claim gates, and operator-signed terms.
contract RegisterTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  function _deadline() internal view returns (uint256) {
    return block.timestamp + 1 days;
  }

  function _sweepDefault() internal returns (SIPABase sipa, bytes memory registrationData) {
    registrationData = _registrationData(NAME_HASH, defaultOwner);
    sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  // ── happy path ──

  function test_registersWritesNameAndRecordPaysFeeAndBridges() external {
    uint256 portalBefore = underlying.balanceOf(address(portal));
    uint256 depositFee = feeStore.depositFee(underlying);

    (SIPABase sipa,) = _sweepDefault();

    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(nameRegistry.nameOf(defaultOwner), NAME_HASH);
    AccountMetadataRegistry.UserRecord memory r = metadataRegistry.getUserRecord(defaultOwner);
    assertEq(r.l2Address, L2_ADDRESS);
    assertEq(r.rollupVersion, ROLLUP_VERSION);
    assertEq(r.publicKey.x, G_X);
    assertEq(r.publicKey.y, G_Y);
    assertEq(r.resolverOperator, resolverOperatorAddr);

    assertEq(underlying.balanceOf(FEE_BENEFICIARY), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(relayer), depositFee);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - REGISTRATION_FEE - depositFee);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_bridgesRemainderToRecipientCommitment() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectEmit(true, false, false, false, address(portal));
    emit Deposit(RECIPIENT_COMMITMENT, 0, 0, 0);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  function test_registerEmitsNameClaimed() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    uint256 nonce = nextNonce++;
    uint256 deadline = _deadline();
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nonce, deadline);

    vm.expectEmit(true, true, true, false, address(nameRegistry));
    emit NameRegistry.NameClaimed(defaultOwner, NAME_HASH, nonce, deadline, auth.signature);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  // The record lands in whatever metadata registry the NameRegistry points at when the sweep runs.
  function test_registerWritesIntoCurrentMetadataRegistry() external {
    AccountMetadataRegistry fresh = new AccountMetadataRegistry(nameRegistry);
    vm.prank(OWNER);
    nameRegistry.updateAccountMetadataRegistry(address(fresh));

    _sweepDefault();

    assertTrue(fresh.hasUserRecord(defaultOwner));
    assertFalse(metadataRegistry.hasUserRecord(defaultOwner));
  }

  // ── brick prevention: a front-runner cannot complete the sweep without the owner's consent ──

  function test_frontRunnerCannotBrickRegistration() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    (, uint256 attackerKey) = makeAddrAndKey("frontRunner");
    bytes memory forged = _consentSig(attackerKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    vm.expectRevert();
    _sweepRegistration(sipa, registrationData, forged, auth, _noTerms());

    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory realAuth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    _sweepRegistration(sipa, registrationData, consent, realAuth, _noTerms());
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
  }

  /// @dev A deposit intent, even one committing to a registration record, cannot register.
  function test_depositIntentDoesNotRegister() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase deposit = SIPABase(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(registrationData),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(pool),
        address(feeStore),
        true
      )
    );
    underlying.mint(address(deposit), DEPOSIT);

    deposit.sweep(address(underlying), relayer, address(depositSubsidyManager), registrationData, "");
    assertEq(nameRegistry.ownerOf(NAME_HASH), address(0));
    assertFalse(metadataRegistry.hasUserRecord(defaultOwner));
  }

  // ── routing-key swap rejected ──

  function test_swappedRoutingKeysOnFundedSIPARevert() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    bytes memory swapped = _registrationDataFull(
      NAME_HASH,
      defaultOwner,
      AccountMetadataRegistry.K1Point(G_X, G_Y),
      keccak256("attacker-l2"),
      resolverOperatorAddr,
      ROLLUP_VERSION,
      DEFAULT_BENEFICIARY_ID
    );
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    _sweepRegistration(sipa, swapped, consent, auth, _noTerms());
  }

  function test_swappedRoutingKeysOnAttackerSIPAFailConsent() external {
    bytes memory swapped = _registrationDataFull(
      NAME_HASH,
      defaultOwner,
      AccountMetadataRegistry.K1Point(G_X, G_Y),
      keccak256("attacker-l2"),
      resolverOperatorAddr,
      ROLLUP_VERSION,
      DEFAULT_BENEFICIARY_ID
    );
    SIPABase attackerSipa = _deployAndFund(swapped, DEPOSIT);

    bytes memory original = _registrationData(NAME_HASH, defaultOwner);
    assertNotEq(address(attackerSipa), address(_deployRegistrationSIPA(original)), "swapped record is a different SIPA");

    bytes memory victimConsent = _consentSig(bootstrapKey, original);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    _sweepRegistration(attackerSipa, swapped, victimConsent, auth, _noTerms());
  }

  // ── consent ──

  function test_consentByWrongKeyReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    (, uint256 attackerKey) = makeAddrAndKey("attacker");
    bytes memory forged = _consentSig(attackerKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    _sweepRegistration(sipa, registrationData, forged, auth, _noTerms());
  }

  function test_consentForDifferentOwnerReverts() external {
    (, uint256 otherBootstrapKey) = makeAddrAndKey("otherBootstrap");
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(otherBootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  // The consent binds the metadata registry: one signed for another registry recovers a stranger.
  function test_consentBoundToOtherMetadataRegistryReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSigFor(bootstrapKey, registrationData, makeAddr("otherMetadataRegistry"));
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectPartialRevert(Errors.RegistrationController__InvalidConsent.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  // ── fee-token mismatch ──

  function test_wrongFeeTokenReverts() external {
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployRegistrationSIPA(registrationData);
    other.mint(address(sipa), DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.RegistrationController__FeeTokenMismatch.selector, address(other), address(underlying)
      )
    );
    sipa.sweep(
      address(other), relayer, address(depositSubsidyManager), registrationData, _regProofs(consent, auth, _noTerms())
    );
  }

  // ── name mismatch: a claim for one name cannot register another ──

  function test_claimForDifferentNameReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(keccak256("other.oxide.eth"), defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.NameRegistry__InvalidDomainSignature.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  // ── double register ──

  function test_sameNameByDifferentOwnerReverts() external {
    _sweepDefault();

    (address bootstrap2, uint256 bootstrapKey2) = makeAddrAndKey("bootstrap2");
    address owner2 = accountFactory.predictAccountAddress(bootstrap2);
    bytes memory data2 = _registrationData(NAME_HASH, owner2);
    SIPABase sipa2 = _deployAndFund(data2, DEPOSIT);
    bytes memory consent2 = _consentSig(bootstrapKey2, data2);
    DomainAuth memory auth2 = _domainAuth(NAME_HASH, owner2, nextNonce++, _deadline());

    vm.expectRevert(Errors.NameRegistry__NameAlreadyRegistered.selector);
    _sweepRegistration(sipa2, data2, consent2, auth2, _noTerms());
  }

  function test_sameOwnerTwiceReverts() external {
    _sweepDefault();

    bytes32 name2 = keccak256("second.oxide.eth");
    bytes memory data2 = _registrationData(name2, defaultOwner);
    SIPABase sipa2 = _deployAndFund(data2, DEPOSIT);
    bytes memory consent2 = _consentSig(bootstrapKey, data2);
    DomainAuth memory auth2 = _domainAuth(name2, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.NameRegistry__OwnerAlreadyHasName.selector);
    _sweepRegistration(sipa2, data2, consent2, auth2, _noTerms());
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

  // ── operator-signed terms ──

  function test_signedZeroFeeTermsSkipFee() external {
    SignedTerms memory terms = _signedTerms(NAME_HASH, defaultOwner, 0, REGISTRATION_MIN, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, terms);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    uint256 depositFee = feeStore.depositFee(underlying);
    uint256 portalBefore = underlying.balanceOf(address(portal));
    _sweepRegistration(sipa, registrationData, consent, auth, terms);

    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - depositFee);
  }

  function test_signedReducedTermsRegisterBelowImmutableFloor() external {
    SignedTerms memory terms = _signedTerms(NAME_HASH, defaultOwner, 0, 0, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, terms);
    uint256 amount = 1 ether; // below REGISTRATION_MIN, still above the pool's deposit fee
    SIPABase sipa = _deployAndFund(registrationData, amount);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    uint256 depositFee = feeStore.depositFee(underlying);
    uint256 portalBefore = underlying.balanceOf(address(portal));
    _sweepRegistration(sipa, registrationData, consent, auth, terms);

    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, amount - depositFee);
  }

  function test_signedLowerFloorAdmitsBalanceBetweenFloors() external {
    uint256 signedFee = 0.5 ether;
    uint256 signedMin = 5 ether;
    uint256 amount = 8 ether;
    assertLt(amount, REGISTRATION_MIN + REGISTRATION_FEE);

    SignedTerms memory terms = _signedTerms(NAME_HASH, defaultOwner, signedFee, signedMin, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, terms);
    SIPABase sipa = _deployAndFund(registrationData, amount);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    _sweepRegistration(sipa, registrationData, consent, auth, terms);

    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), signedFee);
  }

  function test_signedHigherFloorRejectsBalanceBetweenFloors() external {
    uint256 signedFee = 2 * REGISTRATION_FEE;
    uint256 signedMin = 2 * REGISTRATION_MIN;
    uint256 amount = REGISTRATION_MIN + REGISTRATION_FEE;

    SignedTerms memory terms = _signedTerms(NAME_HASH, defaultOwner, signedFee, signedMin, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, terms);
    SIPABase sipa = _deployAndFund(registrationData, amount);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(Errors.RegistrationController__BalanceBelowFloor.selector, amount, signedMin + signedFee)
    );
    _sweepRegistration(sipa, registrationData, consent, auth, terms);
  }

  function test_signedHigherFeeIsPaid() external {
    uint256 signedFee = 2 * REGISTRATION_FEE;

    SignedTerms memory terms =
      _signedTerms(NAME_HASH, defaultOwner, signedFee, REGISTRATION_MIN, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, terms);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    uint256 depositFee = feeStore.depositFee(underlying);
    uint256 portalBefore = underlying.balanceOf(address(portal));
    _sweepRegistration(sipa, registrationData, consent, auth, terms);

    assertEq(underlying.balanceOf(FEE_BENEFICIARY), signedFee);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - signedFee - depositFee);
  }

  function test_signedTermsStillEnforceSignedMinDeposit() external {
    SignedTerms memory terms = _signedTerms(NAME_HASH, defaultOwner, 0, REGISTRATION_MIN, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, terms);
    // Below the signed floor even with the fee at zero.
    uint256 amount = REGISTRATION_MIN - 1;
    SIPABase sipa = _deployAndFund(registrationData, amount);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(Errors.RegistrationController__BalanceBelowFloor.selector, amount, REGISTRATION_MIN)
    );
    _sweepRegistration(sipa, registrationData, consent, auth, terms);
  }

  function test_signedTermsEmitTermsApplied() external {
    uint256 termsNonce = nextNonce++;
    uint256 termsDeadline = _deadline();
    SignedTerms memory terms =
      _signedTerms(NAME_HASH, defaultOwner, REGISTRATION_FEE, REGISTRATION_MIN, termsNonce, termsDeadline);
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, terms);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectEmit(true, true, false, true, address(registrationController));
    emit RegistrationController.TermsApplied(
      defaultOwner, NAME_HASH, REGISTRATION_FEE, REGISTRATION_MIN, termsNonce, termsDeadline
    );
    _sweepRegistration(sipa, registrationData, consent, auth, terms);
  }

  /// @dev An intent that commits to operator-signed terms cannot be swept without them.
  function test_committedTermsCannotBeOmitted() external {
    uint256 signedFee = 2 * REGISTRATION_FEE;
    SignedTerms memory premium =
      _signedTerms(NAME_HASH, defaultOwner, signedFee, REGISTRATION_MIN, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, premium);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    // Sweeping with empty terms cannot settle at the cheap default schedule.
    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.RegistrationController__TermsCommitmentMismatch.selector,
        _termsCommitment(NAME_HASH, defaultOwner, _noTerms()),
        _termsCommitment(NAME_HASH, defaultOwner, premium)
      )
    );
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());

    // Nothing was consumed: the same SIPA sweeps with the committed terms and pays the signed fee.
    _sweepRegistration(sipa, registrationData, consent, auth, premium);
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), signedFee);
  }

  /// @dev The commitment also pins WHICH terms apply: other valid operator-signed terms for the same name and owner
  ///      cannot be substituted.
  function test_committedTermsCannotBeSwapped() external {
    SignedTerms memory premium =
      _signedTerms(NAME_HASH, defaultOwner, 2 * REGISTRATION_FEE, REGISTRATION_MIN, nextNonce++, _deadline());
    SignedTerms memory waiver = _signedTerms(NAME_HASH, defaultOwner, 0, 0, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, premium);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.RegistrationController__TermsCommitmentMismatch.selector,
        _termsCommitment(NAME_HASH, defaultOwner, waiver),
        _termsCommitment(NAME_HASH, defaultOwner, premium)
      )
    );
    _sweepRegistration(sipa, registrationData, consent, auth, waiver);
  }

  /// @dev The inverse direction: an intent committed to the default schedule rejects presented terms, so a
  ///      front-runner cannot charge a payer a schedule they never chose.
  function test_uncommittedTermsAreRejected() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    SignedTerms memory terms = _signedTerms(NAME_HASH, defaultOwner, 0, 0, nextNonce++, _deadline());

    vm.expectRevert(Errors.RegistrationController__UnexpectedTerms.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, terms);
  }

  /// @dev The commitment pins the signed values, not the signature — a forged signature over committed values still
  ///      reaches, and fails, the signer check.
  function test_forgedTermsRevert() external {
    (, uint256 attackerKey) = makeAddrAndKey("termsForger");
    SignedTerms memory terms =
      _signedTermsSignedBy(attackerKey, NAME_HASH, defaultOwner, 0, 0, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, terms);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.RegistrationController__InvalidTermsSignature.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, terms);
  }

  function test_expiredTermsRevert() external {
    SignedTerms memory terms = _signedTerms(NAME_HASH, defaultOwner, 0, 0, nextNonce++, block.timestamp - 1);
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, terms);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.RegistrationController__TermsExpired.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, terms);
  }

  function test_replayedTermsNonceReverts() external {
    uint256 termsNonce = nextNonce++;

    {
      SignedTerms memory terms1 = _signedTerms(NAME_HASH, defaultOwner, 0, 0, termsNonce, _deadline());
      bytes memory data1 = _registrationDataWithTerms(NAME_HASH, defaultOwner, terms1);
      SIPABase sipa1 = _deployAndFund(data1, DEPOSIT);
      _sweepRegistration(
        sipa1,
        data1,
        _consentSig(bootstrapKey, data1),
        _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
        terms1
      );
    }

    (, uint256 bootstrapKey2) = makeAddrAndKey("bootstrap2");
    address owner2 = _ownerOf(bootstrapKey2);
    bytes32 name2 = keccak256("bob.oxide.eth");
    SignedTerms memory replayTerms = _signedTerms(name2, owner2, 0, 0, termsNonce, _deadline());
    bytes memory data2 = _registrationDataWithTerms(name2, owner2, replayTerms);
    SIPABase sipa2 = _deployAndFund(data2, DEPOSIT);
    bytes memory consent2 = _consentSig(bootstrapKey2, data2);
    DomainAuth memory auth2 = _domainAuth(name2, owner2, nextNonce++, _deadline());

    vm.expectRevert(Errors.RegistrationController__TermsNonceAlreadyUsed.selector);
    _sweepRegistration(sipa2, data2, consent2, auth2, replayTerms);
  }

  function test_signedTermsFeeRoutesToSelectedBeneficiary() external {
    address funder2 = makeAddr("funder2");
    vm.prank(regDomainOwner);
    uint256 id = registrationController.addBeneficiary(funder2);

    SignedTerms memory terms =
      _signedTerms(NAME_HASH, defaultOwner, REGISTRATION_FEE, REGISTRATION_MIN, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataFullWithTerms(
      NAME_HASH,
      defaultOwner,
      AccountMetadataRegistry.K1Point(G_X, G_Y),
      L2_ADDRESS,
      resolverOperatorAddr,
      ROLLUP_VERSION,
      id,
      _termsCommitment(NAME_HASH, defaultOwner, terms)
    );
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    _sweepRegistration(sipa, registrationData, consent, auth, terms);

    assertEq(underlying.balanceOf(funder2), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
  }

  // ── registrationData that does not hash to the SIPA's commitment ──

  function test_mismatchedRegistrationDataReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory other = _registrationData(keccak256("different"), defaultOwner);
    bytes memory consent = _consentSig(bootstrapKey, other);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    _sweepRegistration(sipa, other, consent, auth, _noTerms());
  }

  // ── owner-account deploy at registration ──

  function test_deploysOwnerAccountAtRegistration() external {
    assertEq(defaultOwner.code.length, 0, "owner account not deployed yet");

    _sweepDefault();

    assertGt(defaultOwner.code.length, 0, "owner account deployed at registration");
    assertEq(defaultOwner, accountFactory.predictAccountAddress(bootstrap));
  }

  function test_predeployedOwnerAccountIsNoOp() external {
    accountFactory.deploy(bootstrap);
    bytes32 codeHashBefore = defaultOwner.codehash;

    _sweepDefault();

    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(defaultOwner.codehash, codeHashBefore, "account not redeployed");
  }

  // ── beneficiary allowlist + per-registration selection ──

  function test_feeRoutesToSelectedBeneficiary() external {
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
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());

    assertEq(underlying.balanceOf(funder2), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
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

  function test_swappedBeneficiaryIdOnFundedSIPAReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    vm.prank(regDomainOwner);
    uint256 id2 = registrationController.addBeneficiary(makeAddr("funder2"));
    bytes memory swapped = _registrationDataFull(
      NAME_HASH,
      defaultOwner,
      AccountMetadataRegistry.K1Point(G_X, G_Y),
      L2_ADDRESS,
      resolverOperatorAddr,
      ROLLUP_VERSION,
      id2
    );
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    _sweepRegistration(sipa, swapped, consent, auth, _noTerms());
  }

  function test_addBeneficiaryOnlyDomainOwner() external {
    vm.expectRevert(Errors.RegistrationController__NotDomainOwner.selector);
    registrationController.addBeneficiary(makeAddr("funder2"));
  }
}
