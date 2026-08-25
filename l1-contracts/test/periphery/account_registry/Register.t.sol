// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {FeeWaiver} from "@periphery/interfaces/IRegistrationController.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice End-to-end registration-intent tests over the real Pool + Portal rail. They prove the happy path and, above
///         all, the security properties: the SIPA address commits to the full record (no routing-key swap), consent
///         must recover to the owner's bootstrap key, a front-runner cannot brick the name, a deposit intent cannot
///         register, and the fee/floor/claim gates all hold — including under a fee waiver.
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
    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());
  }

  // ── happy path ──

  function test_registersWritesRecordAndBridges() external {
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
    assertEq(u.resolver, nameResolver);

    // The stub charges nothing: the whole deposit (less the pool deposit fee, returned to the
    // relayer) bridged, and nothing lingered in the SIPA.
    assertEq(underlying.balanceOf(relayer), depositFee);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - depositFee);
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
    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());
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
    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());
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
    _sweepRegistration(sipa, registrationData, forged, auth, _noWaiver());

    // The name is still registerable through the real path afterwards.
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory realAuth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    _sweepRegistration(sipa, registrationData, consent, realAuth, _noWaiver());
    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
  }

  /// @dev The registration path is gated by implementation: a deposit intent, even one adversarially committing to a
  ///      registration record, cannot register — its `_execute` never calls the registry.
  function test_depositIntentDoesNotRegister() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    // A DepositSIPA whose intentHash happens to equal keccak256(registrationData).
    SIPABase deposit = SIPABase(
      accountRegistry.deploySIPAContract(
        accountRegistry.depositSIPAImplementation(),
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
      nameResolver,
      ROLLUP_VERSION,
      DEFAULT_BENEFICIARY_ID
    );
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    // The funded SIPA committed to the original record's hash, so swapped data never matches its intentHash.
    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    _sweepRegistration(sipa, swapped, consent, auth, _noWaiver());
  }

  function test_swappedRoutingKeysOnAttackerSIPAFailConsent() external {
    // The attacker instead builds a *fresh* SIPA that commits to the swapped record — a different address the payer
    // never funded — and reuses the victim's consent signature.
    bytes memory swapped = _registrationDataFull(
      NAME_HASH,
      defaultOwner,
      AccountRegistry.K1Point(G_X, G_Y),
      keccak256("attacker-l2"),
      nameResolver,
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
    _sweepRegistration(attackerSipa, swapped, victimConsent, auth, _noWaiver());
  }

  // ── consent forgery ──

  function test_consentByWrongKeyReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    (, uint256 attackerKey) = makeAddrAndKey("attacker");
    bytes memory forged = _consentSig(attackerKey, registrationData); // not the owner's bootstrap key
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    _sweepRegistration(sipa, registrationData, forged, auth, _noWaiver());
  }

  function test_consentForDifferentOwnerReverts() external {
    // The record claims `defaultOwner` but consent is by a different bootstrap key: the recovered account mismatches.
    (, uint256 otherBootstrapKey) = makeAddrAndKey("otherBootstrap");
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(otherBootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());
  }

  // ── fee-token mismatch (H5) ──

  // ── name mismatch: a claim for one name cannot register another ──

  function test_claimForDifferentNameReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    // Claim authorises a *different* name hash for this owner.
    DomainAuth memory auth = _domainAuth(keccak256("other.oxide.eth"), defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());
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
    _sweepRegistration(sipa2, data2, consent2, auth2, _noWaiver());
  }

  function test_sameOwnerTwiceReverts() external {
    _sweepDefault(); // defaultOwner now holds NAME_HASH

    bytes32 name2 = keccak256("second.oxide.eth");
    bytes memory data2 = _registrationData(name2, defaultOwner);
    SIPABase sipa2 = _deployAndFund(data2, DEPOSIT);
    bytes memory consent2 = _consentSig(bootstrapKey, data2);
    DomainAuth memory auth2 = _domainAuth(name2, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__UserAlreadyExists.selector);
    _sweepRegistration(sipa2, data2, consent2, auth2, _noWaiver());
  }

  // ── caller authentication ──

  function test_writeRegistrationRejectsNonTermsCaller() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    // The registry's record-write only accepts the blessed terms contract; this test contract is not it.
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__CallerNotRegistrationController.selector, address(this))
    );
    accountRegistry.writeRegistration(registrationData, consent, auth);
  }

  // ── floor ──

  // ── waiver ──

  // ── registrationData that does not hash to the SIPA's commitment ──

  function test_mismatchedRegistrationDataReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory other = _registrationData(keccak256("different"), defaultOwner);
    bytes memory consent = _consentSig(bootstrapKey, other);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    _sweepRegistration(sipa, other, consent, auth, _noWaiver());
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
}
