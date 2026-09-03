// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {SignedTerms} from "@periphery/interfaces/IRegistrationController.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice End-to-end registration-intent tests over the real Pool + Portal rail. They prove the happy path and, above
///         all, the security properties: the SIPA address commits to the full record (no routing-key swap), consent
///         must recover to the owner's bootstrap key, a front-runner cannot brick the name, a deposit intent cannot
///         register, and the fee/floor/claim gates all hold — including under operator-signed terms.
contract RegisterTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  function _deadline() internal view returns (uint256) {
    return block.timestamp + 1 days;
  }

  /// @dev Run the full default registration through the SIPA registration sweep.
  function _sweepDefault() internal returns (SIPABase sipa, bytes memory registrationData) {
    registrationData = _registrationData(NAME_HASH, defaultOwner);
    sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  // ── happy path ──

  function test_registersWritesRecordPaysFeeAndBridges() external {
    uint256 portalBefore = underlying.balanceOf(address(portal));
    uint256 depositFee = feeStore.depositFee(underlying);

    (SIPABase sipa,) = _sweepDefault();

    // The name resolves immediately to the full signed record.
    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    AccountRegistry.User memory u = accountRegistry.getUser(defaultOwner);
    assertEq(u.nameHash, NAME_HASH);
    assertEq(u.l2Address, L2_ADDRESS);
    assertEq(u.rollupVersion, ROLLUP_VERSION);
    assertEq(u.publicKey.x, G_X);
    assertEq(u.publicKey.y, G_Y);
    assertEq(u.resolverOperator, resolverOperatorAddr);

    // Fee went to the beneficiary; the remainder bridged; the relayer got the deposit fee; nothing lingered in SIPA.
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(relayer), depositFee);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - REGISTRATION_FEE - depositFee);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  /// @dev The remainder bridges to the record's `recipientCommitment`, not the persistent account `l2Address`.
  function test_bridgesRemainderToRecordRecipientCommitment() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    // Only topic1 (the indexed recipientCommitment) is asserted; the amount/key/index are left unchecked.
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

    vm.expectEmit(true, true, true, false, address(accountRegistry));
    emit AccountRegistry.NameClaimed(defaultOwner, NAME_HASH, nonce, deadline, auth.signature);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  // ── brick prevention (H1): a front-runner cannot complete the sweep without the owner's consent ──

  function test_frontRunnerCannotBrickRegistration() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    // A front-runner sweeps with the right record but forged consent: register rejects it, so nothing is marked and
    // the name stays registerable.
    (, uint256 attackerKey) = makeAddrAndKey("frontRunner");
    bytes memory forged = _consentSig(attackerKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    vm.expectRevert();
    _sweepRegistration(sipa, registrationData, forged, auth, _noTerms());

    // The name is still registerable through the real path afterwards.
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory realAuth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    _sweepRegistration(sipa, registrationData, consent, realAuth, _noTerms());
    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
  }

  /// @dev The registration path is gated by implementation: a deposit intent, even one adversarially committing to a
  ///      registration record, cannot register — its `_execute` never calls the registry.
  function test_depositIntentDoesNotRegister() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    // A DepositSIPA whose intentHash happens to equal keccak256(registrationData).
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

    // Sweeping it forwards the funds as a plain deposit (no proofs consumed) and registers nothing.
    deposit.sweep(address(underlying), relayer, address(depositSubsidyManager), registrationData, "");
    assertEq(accountRegistry.userByNameHash(NAME_HASH), address(0));
  }

  // ── routing-key-swap front-run rejected (C1) ──

  function test_swappedRoutingKeysOnFundedSIPARevert() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    // A relayer/front-runner rebuilds the record with a different L2 routing address, keeping the owner.
    bytes memory swapped = _registrationDataFull(
      NAME_HASH,
      defaultOwner,
      AccountRegistry.K1Point(G_X, G_Y),
      keccak256("attacker-l2"),
      resolverOperatorAddr,
      ROLLUP_VERSION,
      DEFAULT_BENEFICIARY_ID
    );
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    // The funded SIPA committed to the original record's hash, so swapped data never matches its intentHash.
    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    _sweepRegistration(sipa, swapped, consent, auth, _noTerms());
  }

  function test_swappedRoutingKeysOnAttackerSIPAFailConsent() external {
    // The attacker instead builds a *fresh* SIPA that commits to the swapped record — a different address the payer
    // never funded — and reuses the victim's consent signature.
    bytes memory swapped = _registrationDataFull(
      NAME_HASH,
      defaultOwner,
      AccountRegistry.K1Point(G_X, G_Y),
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

    // Consent is over the original bytes, so it recovers a stranger for the swapped bytes: no valid consent exists
    // for swapped routing keys without the owner's bootstrap key.
    vm.expectRevert();
    _sweepRegistration(attackerSipa, swapped, victimConsent, auth, _noTerms());
  }

  // ── consent forgery ──

  function test_consentByWrongKeyReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    (, uint256 attackerKey) = makeAddrAndKey("attacker");
    bytes memory forged = _consentSig(attackerKey, registrationData); // not the owner's bootstrap key
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    _sweepRegistration(sipa, registrationData, forged, auth, _noTerms());
  }

  function test_consentForDifferentOwnerReverts() external {
    // The record claims `defaultOwner` but consent is by a different bootstrap key: the recovered account mismatches.
    (, uint256 otherBootstrapKey) = makeAddrAndKey("otherBootstrap");
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(otherBootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  // ── fee-token mismatch (H5) ──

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
    // Claim authorises a *different* name hash for this owner.
    DomainAuth memory auth = _domainAuth(keccak256("other.oxide.eth"), defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  // ── double register ──

  function test_sameNameByDifferentOwnerReverts() external {
    _sweepDefault(); // alice takes NAME_HASH

    (address bootstrap2, uint256 bootstrapKey2) = makeAddrAndKey("bootstrap2");
    address owner2 = accountFactory.predictAccountAddress(bootstrap2);
    bytes memory data2 = _registrationData(NAME_HASH, owner2);
    SIPABase sipa2 = _deployAndFund(data2, DEPOSIT);
    bytes memory consent2 = _consentSig(bootstrapKey2, data2);
    DomainAuth memory auth2 = _domainAuth(NAME_HASH, owner2, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__NameHashAlreadyRegistered.selector);
    _sweepRegistration(sipa2, data2, consent2, auth2, _noTerms());
  }

  function test_sameOwnerTwiceReverts() external {
    _sweepDefault(); // defaultOwner now holds NAME_HASH

    bytes32 name2 = keccak256("second.oxide.eth");
    bytes memory data2 = _registrationData(name2, defaultOwner);
    SIPABase sipa2 = _deployAndFund(data2, DEPOSIT);
    bytes memory consent2 = _consentSig(bootstrapKey, data2);
    DomainAuth memory auth2 = _domainAuth(name2, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__UserAlreadyExists.selector);
    _sweepRegistration(sipa2, data2, consent2, auth2, _noTerms());
  }

  // ── caller authentication ──

  function test_registerUserRejectsNonControllerCaller() external {
    bytes memory recordData = _recordData(NAME_HASH, defaultOwner);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    // The registry's record-write only accepts the blessed controller; this test contract is not it.
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__CallerNotRegistrationController.selector, address(this))
    );
    accountRegistry.registerUser(recordData, auth);
  }

  // ── floor ──

  function test_belowFloorReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    // One wei short of MIN + FEE.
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

    // No fee reached the beneficiary; the whole deposit (less the pool deposit fee) bridged, and the name is
    // registered.
    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - depositFee);
  }

  /// @dev Signed reduced terms replace the immutable floor entirely: fee 0 + minDeposit 0 registers a deposit far
  ///      below `REGISTRATION_MIN + REGISTRATION_FEE`.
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

    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, amount - depositFee);
  }

  /// @dev A signed floor below the immutable one admits a balance between the two floors — and its signed fee is the
  ///      one paid, not `REGISTRATION_FEE`.
  function test_signedLowerFloorAdmitsBalanceBetweenFloors() external {
    uint256 signedFee = 0.5 ether;
    uint256 signedMin = 5 ether;
    uint256 amount = 8 ether; // signed floor 5.5 <= 8 < immutable floor 11
    assertLt(amount, REGISTRATION_MIN + REGISTRATION_FEE);

    SignedTerms memory terms = _signedTerms(NAME_HASH, defaultOwner, signedFee, signedMin, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataWithTerms(NAME_HASH, defaultOwner, terms);
    SIPABase sipa = _deployAndFund(registrationData, amount);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    _sweepRegistration(sipa, registrationData, consent, auth, terms);

    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), signedFee);
  }

  /// @dev A signed floor above the immutable one is enforced: a balance meeting the immutable floor but not the
  ///      signed one reverts with the signed floor.
  function test_signedHigherFloorRejectsBalanceBetweenFloors() external {
    uint256 signedFee = 2 * REGISTRATION_FEE;
    uint256 signedMin = 2 * REGISTRATION_MIN;
    uint256 amount = REGISTRATION_MIN + REGISTRATION_FEE; // meets the immutable floor, not the signed one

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
    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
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

    // First registration consumes the terms nonce.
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

    // A second registration reusing the same terms nonce is rejected.
    (, uint256 bootstrapKey2) = makeAddrAndKey("bootstrap2");
    address owner2 = _ownerOf(bootstrapKey2);
    bytes32 name2 = keccak256("bob.oxide.eth");
    SignedTerms memory replayTerms = _signedTerms(name2, owner2, 0, 0, termsNonce, _deadline());
    bytes memory data2 = _registrationDataWithTerms(name2, owner2, replayTerms);
    SIPABase sipa2 = _deployAndFund(data2, DEPOSIT);

    vm.expectRevert(Errors.RegistrationController__TermsNonceAlreadyUsed.selector);
    _sweepRegistration(
      sipa2, data2, _consentSig(bootstrapKey2, data2), _domainAuth(name2, owner2, nextNonce++, _deadline()), replayTerms
    );
  }

  /// @dev A paid registration under signed terms still routes the fee to the allowlisted beneficiary the record
  ///      selects.
  function test_signedTermsFeeRoutesToSelectedBeneficiary() external {
    address funder2 = makeAddr("funder2");
    vm.prank(regDomainOwner);
    uint256 id = registrationController.addBeneficiary(funder2);

    SignedTerms memory terms =
      _signedTerms(NAME_HASH, defaultOwner, REGISTRATION_FEE, REGISTRATION_MIN, nextNonce++, _deadline());
    bytes memory registrationData = _registrationDataFullWithTerms(
      NAME_HASH,
      defaultOwner,
      AccountRegistry.K1Point(G_X, G_Y),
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

  // ── owner-account deploy at registration (step 10) ──

  function test_deploysOwnerAccountAtRegistration() external {
    assertEq(defaultOwner.code.length, 0, "owner account not deployed yet");

    _sweepDefault();

    // The account is live at exactly the factory's prediction for the bootstrap key, so its XMTP binding and later
    // ops have a deployed account to target.
    assertGt(defaultOwner.code.length, 0, "owner account deployed at registration");
    assertEq(defaultOwner, accountFactory.predictAccountAddress(bootstrap));
  }

  function test_predeployedOwnerAccountIsNoOp() external {
    // Pre-deploying the account makes step 10 a no-op: registration still succeeds and the account is not redeployed.
    accountFactory.deploy(bootstrap);
    bytes32 codeHashBefore = defaultOwner.codehash;

    _sweepDefault();

    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    assertEq(defaultOwner.codehash, codeHashBefore, "account not redeployed");
  }

  // ── beneficiary allowlist + per-registration selection ──

  function test_feeRoutesToSelectedBeneficiary() external {
    // The operator allowlists a second funder; a registration selecting it routes the fee there, not to id 0.
    address funder2 = makeAddr("funder2");
    vm.prank(regDomainOwner);
    uint256 id = registrationController.addBeneficiary(funder2);

    bytes memory registrationData = _registrationDataFull(
      NAME_HASH, defaultOwner, AccountRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION, id
    );
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());

    assertEq(underlying.balanceOf(funder2), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
  }

  function test_unallowlistedBeneficiaryReverts() external {
    uint256 badId = 999; // never added to the allowlist
    bytes memory registrationData = _registrationDataFull(
      NAME_HASH,
      defaultOwner,
      AccountRegistry.K1Point(G_X, G_Y),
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
    // A relayer tries to redirect the fee to a different allowlisted funder on the already-funded SIPA.
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner); // id 0
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    vm.prank(regDomainOwner);
    uint256 id2 = registrationController.addBeneficiary(makeAddr("funder2"));
    bytes memory swapped = _registrationDataFull(
      NAME_HASH, defaultOwner, AccountRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION, id2
    );
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    // The funded SIPA committed to the id-0 record's hash, so swapped-id data never matches its intentHash.
    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    _sweepRegistration(sipa, swapped, consent, auth, _noTerms());
  }

  function test_addBeneficiaryOnlyDomainOwner() external {
    vm.expectRevert(Errors.RegistrationController__NotDomainOwner.selector);
    registrationController.addBeneficiary(makeAddr("funder2"));
  }
}
