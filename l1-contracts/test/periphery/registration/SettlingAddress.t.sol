// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice A registration settles from the address the payer was given, and from no other.
///
///         `SIPAFactory.deploySIPA` is permissionless and only two of a clone's four args enter its `intentHash`, so
///         one commitment has an unbounded family of addresses and `_requireRegistrationSIPA` admits every one of
///         them. The whole registration payload is public well before the deposit lands — the wallet broadcasts
///         `registrationData` and the proofs to relayers and only then tells the user where to pay — so a second
///         clone over the same intent is cheap to mint and cheap to fund.
///
///         Settling from one is not a recoverable error. `claimName` spends the operator's NameClaim and writes the
///         name, the victim's own SIPA then reverts at `NameAlreadyRegistered` on every later sweep, and the wallet
///         reads the registry, sees the name mapped to the account it expected, and closes the registration as
///         confirmed — with the deposit still sitting at an address that can never spend it.
///
///         The consent digest names the settling SIPA, so the owner's signature authorizes exactly one address.
contract SettlingAddressTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  address internal attacker = makeAddr("attacker");

  function _deadline() internal view returns (uint256) {
    return block.timestamp + 1 days;
  }

  /// @dev A clone of the same implementation over the same commitment, funded by the attacker, at an address the
  ///      owner never signed for.
  function _parallelSIPA(bytes memory registrationData, address recovery, bool resweepable)
    internal
    returns (SIPABase sipa)
  {
    sipa = SIPABase(
      sipaFactory.deploySIPA(
        address(registrationSIPAImplementation), keccak256(registrationData), recovery, ROLLUP_VERSION, resweepable
      )
    );
    assertTrue(sipaFactory.isBlessed(address(sipa)), "provenance admits it; only the consent does not");
    underlying.mint(address(sipa), REGISTRATION_MIN + REGISTRATION_FEE);
  }

  // ── one intent, many addresses ──

  function test_aParallelSIPAOverTheSameIntentCannotSettle() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase victim = _deployAndFund(registrationData, DEPOSIT);
    // The recovery address moves the clone without touching what it commits to.
    SIPABase parallel = _parallelSIPA(registrationData, makeAddr("attackerRecovery"), true);
    assertNotEq(address(parallel), address(victim));

    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    uint256 nonce = nextNonce++;
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nonce, _deadline());

    vm.prank(attacker);
    vm.expectPartialRevert(Errors.RegistrationController__InvalidConsent.selector);
    parallel.sweep(address(underlying), attacker, registrationData, _regProofs(consent, auth, _noTerms()));

    // Nothing was spent: the name is free and the operator's claim is still live for the victim's own sweep.
    assertEq(nameRegistry.ownerOf(NAME_HASH), address(0));
    assertFalse(nameRegistry.usedDomainOwnerNonces(nonce));
    _sweepRegistration(victim, registrationData, consent, auth, _noTerms());
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(address(victim)), 0);
  }

  /// @dev `resweepable` is the other arg outside the intent hash, so committing the recovery address to the hash
  ///      would leave a second address per intent. The consent names the address itself, which closes both.
  function test_aParallelSIPADifferingOnlyInResweepableCannotSettle() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase victim = _deployAndFund(registrationData, DEPOSIT);
    SIPABase parallel = _parallelSIPA(registrationData, regRecovery, false);
    assertNotEq(address(parallel), address(victim));
    assertEq(parallel.recoveryAddress(), victim.recoveryAddress());
    assertEq(parallel.intentHash(), victim.intentHash());

    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.prank(attacker);
    vm.expectPartialRevert(Errors.RegistrationController__InvalidConsent.selector);
    parallel.sweep(address(underlying), attacker, registrationData, _regProofs(consent, auth, _noTerms()));
  }

  // ── the routing words consentSig does not sign directly ──

  /// @dev `consentSig` covers `recordData`, so re-encoding the routing beside it leaves the signature verbatim
  ///      valid. The re-encoded payload hashes differently, which puts it at an address the owner never signed for.
  function test_reEncodedRoutingOnTheAttackersOwnSIPACannotSettle() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);

    // Same record — so the same recovered bootstrap key — with the remainder pointed at an L2 account the attacker
    // owns and the portal notification pointed away.
    bytes memory reRouted = _registrationDataRouted(
      NAME_HASH,
      defaultOwner,
      REGISTRATION_FEE,
      FEE_BENEFICIARY,
      keccak256("attacker-l2-recipient"),
      keccak256("attacker-portal-recipient")
    );
    assertNotEq(keccak256(reRouted), keccak256(registrationData));

    SIPABase reRoutedSipa = _parallelSIPA(reRouted, makeAddr("attackerRecovery"), true);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.prank(attacker);
    vm.expectPartialRevert(Errors.RegistrationController__InvalidConsent.selector);
    reRoutedSipa.sweep(address(underlying), attacker, reRouted, _regProofs(consent, auth, _noTerms()));
  }

  /// @dev And a floor is not what stops it. The attacker owns `recipientCommitment` in its own payload, so any
  ///      balance it must post bridges back to it; only the address binding is load-bearing.
  function test_reEncodedRoutingCannotSettleEvenWhenItPostsTheWholeFloor() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    bytes memory reRouted = _registrationDataRouted(
      NAME_HASH, defaultOwner, REGISTRATION_FEE, FEE_BENEFICIARY, keccak256("attacker-l2-recipient"), bytes32(0)
    );

    SIPABase reRoutedSipa = SIPABase(
      sipaFactory.deploySIPA(
        address(registrationSIPAImplementation), keccak256(reRouted), makeAddr("attackerRecovery"), ROLLUP_VERSION, true
      )
    );
    underlying.mint(address(reRoutedSipa), DEPOSIT);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.prank(attacker);
    vm.expectPartialRevert(Errors.RegistrationController__InvalidConsent.selector);
    reRoutedSipa.sweep(address(underlying), attacker, reRouted, _regProofs(consent, auth, _noTerms()));
  }

  /// @dev `_checkPayment` pins the fee AMOUNT and requires an allowlisted beneficiary, but not WHICH allowlisted
  ///      one. A funder on the allowlist can therefore re-encode the intent to send itself every registration's fee
  ///      and satisfy the payment check in full. The consent refuses it, because the re-encoding moved the address.
  function test_reEncodedBeneficiaryCannotDivertTheFeeToAnotherAllowlistedFunder() external {
    address rival = makeAddr("rivalFunder");
    vm.prank(regDomainOwner);
    registrationController.addBeneficiary(rival);

    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);

    // Same record, same fee, an allowlisted beneficiary — everything `_checkPayment` reads is satisfied.
    bytes memory diverted = _registrationDataRouted(
      NAME_HASH, defaultOwner, REGISTRATION_FEE, rival, RECIPIENT_COMMITMENT, NAME_PORTAL_RECIPIENT
    );
    assertTrue(registrationController.isBeneficiary(rival));
    assertNotEq(keccak256(diverted), keccak256(registrationData));

    SIPABase divertedSipa = _parallelSIPA(diverted, makeAddr("rivalRecovery"), true);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.prank(rival);
    vm.expectPartialRevert(Errors.RegistrationController__InvalidConsent.selector);
    divertedSipa.sweep(address(underlying), rival, diverted, _regProofs(consent, auth, _noTerms()));

    assertEq(underlying.balanceOf(rival), 0, "no fee was diverted");

    // And the payment check really did accept the diversion: with a consent naming that address it settles, and the
    // rival takes the fee. Only the consent stood between them. The rival is both the diverted beneficiary and the
    // relayer, so it collects the funder's share and the relayer's cut, which the base pays out of that same fee.
    underlying.mint(address(divertedSipa), REGISTRATION_MIN + REGISTRATION_FEE);
    bytes memory forDiverted = _consentSigAt(bootstrapKey, diverted, address(divertedSipa));
    vm.prank(rival);
    divertedSipa.sweep(address(underlying), rival, diverted, _regProofs(forDiverted, auth, _noTerms()));
    assertEq(underlying.balanceOf(rival), REGISTRATION_FEE);
  }

  // ── the digest ──

  /// @dev The address is part of the preimage, not an extra check beside it: a consent over the record, the chain
  ///      and the registry alone recovers a stranger.
  function test_consentThatDoesNotNameTheSIPAReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    (bytes memory recordData,,,) = abi.decode(registrationData, (bytes, uint256, bytes32, bytes32));

    bytes32 unbound = keccak256(abi.encode(recordData, block.chainid, nameRegistry.accountMetadataRegistry()));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(bootstrapKey, unbound);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectPartialRevert(Errors.RegistrationController__InvalidConsent.selector);
    _sweepRegistration(sipa, registrationData, abi.encodePacked(r, s, v), auth, _noTerms());
  }

  /// @dev The same owner registering the same record twice signs two consents, one per address.
  function test_aConsentIsUsableAtExactlyOneAddress() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase first = _deployAndFund(registrationData, DEPOSIT);
    SIPABase second = _parallelSIPA(registrationData, makeAddr("secondRecovery"), true);
    underlying.mint(address(second), DEPOSIT);

    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    bytes memory forFirst = _consentSig(bootstrapKey, registrationData);
    vm.expectPartialRevert(Errors.RegistrationController__InvalidConsent.selector);
    _sweepRegistration(second, registrationData, forFirst, auth, _noTerms());

    // Signed for the second address, it settles there and the first is the one left holding a deposit.
    bytes memory forSecond = _consentSigAt(bootstrapKey, registrationData, address(second));
    second.sweep(address(underlying), relayer, registrationData, _regProofs(forSecond, auth, _noTerms()));
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(address(second)), 0);
    assertEq(underlying.balanceOf(address(first)), DEPOSIT);
  }

  /// @dev A record whose owner differs is a different digest anyway; this is the case where only the address does.
  function test_theRecordAloneDoesNotDetermineTheDigest() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    bytes memory a = _consentSigAt(bootstrapKey, registrationData, makeAddr("sipaA"));
    bytes memory b = _consentSigAt(bootstrapKey, registrationData, makeAddr("sipaB"));
    assertNotEq(keccak256(a), keccak256(b));
  }
}
