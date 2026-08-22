// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth, FeeWaiver} from "@periphery/interfaces/IAccountRegistry.sol";
import {SIPA} from "@periphery/SIPA.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice End-to-end registration-by-deposit tests over the real Pool + Portal rail. They prove the happy path and,
///         above all, the security properties: the SIPA address commits to the full record (no routing-key swap),
///         consent must recover to the owner's bootstrap key, the plain sweep cannot brick a registration SIPA, and
///         the fee/floor/claim gates all hold — including under a fee waiver.
contract RegisterTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  function _deadline() internal view returns (uint256) {
    return block.timestamp + 1 days;
  }

  /// @dev Run the full default registration through the SIPA registration sweep.
  function _sweepDefault() internal returns (SIPA sipa, bytes memory registrationData) {
    registrationData = _registrationData(NAME_HASH, defaultOwner);
    sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    sipa.sweep(
      address(underlying), relayer, address(depositSubsidyManager), registrationData, consent, auth, _noWaiver()
    );
  }

  // ── happy path ──

  function test_registersWritesRecordPaysFeeAndBridges() external {
    uint256 portalBefore = underlying.balanceOf(address(portal));
    uint256 depositFee = feeStore.depositFee(underlying);

    (SIPA sipa,) = _sweepDefault();

    // The name resolves immediately to the full signed record.
    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    AccountRegistry.User memory u = accountRegistry.getUser(defaultOwner);
    assertEq(u.nameHash, NAME_HASH);
    assertEq(u.l2Address, L2_ADDRESS);
    assertEq(u.rollupVersion, ROLLUP_VERSION);
    assertEq(u.publicKey.x, G_X);
    assertEq(u.publicKey.y, G_Y);
    assertEq(u.resolver, nameResolver);

    // Fee went to the beneficiary; the remainder bridged; the relayer got the deposit fee; nothing lingered in SIPA.
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(relayer), depositFee);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - REGISTRATION_FEE - depositFee);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_registerEmitsNameClaimed() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    uint256 nonce = nextNonce++;
    uint256 deadline = _deadline();
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nonce, deadline);

    vm.expectEmit(true, true, true, false, address(accountRegistry));
    emit AccountRegistry.NameClaimed(defaultOwner, NAME_HASH, nonce, deadline, auth.signature);
    sipa.sweep(
      address(underlying), relayer, address(depositSubsidyManager), registrationData, consent, auth, _noWaiver()
    );
  }

  // ── brick prevention (H1): the plain sweep must refuse a registration SIPA ──

  function test_plainSweepRevertsOnRegistrationSIPA() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);

    // A front-runner cannot mark the SIPA swept with a plain deposit and brick the name.
    vm.expectRevert(Errors.SIPA__RegistrationSweepRequired.selector);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager));

    // The name is still registerable through the real path afterwards.
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    sipa.sweep(
      address(underlying), relayer, address(depositSubsidyManager), registrationData, consent, auth, _noWaiver()
    );
    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
  }

  function test_registrationSweepRevertsOnPlainSIPA() external {
    // A registration=0 SIPA cannot be driven through the registration overload.
    SIPA plain = SIPA(
      accountRegistry.deploySIPAContract(
        keccak256("rc"), makeAddr("recovery"), ROLLUP_VERSION, address(pool), address(feeStore), true, bytes32(0)
      )
    );
    underlying.mint(address(plain), DEPOSIT);
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.SIPA__NotRegistrationSIPA.selector);
    plain.sweep(
      address(underlying), relayer, address(depositSubsidyManager), registrationData, consent, auth, _noWaiver()
    );
  }

  // ── routing-key-swap front-run rejected (C1) ──

  function test_swappedRoutingKeysOnFundedSIPARevert() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);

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

    // The funded SIPA committed to the original record's hash, so swapped data never matches it.
    vm.expectRevert(Errors.SIPA__RegistrationDataMismatch.selector);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), swapped, consent, auth, _noWaiver());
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
    SIPA attackerSipa = _deployAndFund(swapped, DEPOSIT);

    bytes memory original = _registrationData(NAME_HASH, defaultOwner);
    assertNotEq(address(attackerSipa), address(_deployRegistrationSIPA(original)), "swapped record is a different SIPA");

    bytes memory victimConsent = _consentSig(bootstrapKey, original);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    // Consent is over the original bytes, so it recovers a stranger for the swapped bytes: no valid consent exists
    // for swapped routing keys without the owner's bootstrap key.
    vm.expectRevert();
    attackerSipa.sweep(
      address(underlying), relayer, address(depositSubsidyManager), swapped, victimConsent, auth, _noWaiver()
    );
  }

  // ── consent forgery ──

  function test_consentByWrongKeyReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);
    (, uint256 attackerKey) = makeAddrAndKey("attacker");
    bytes memory forged = _consentSig(attackerKey, registrationData); // not the owner's bootstrap key
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    sipa.sweep(
      address(underlying), relayer, address(depositSubsidyManager), registrationData, forged, auth, _noWaiver()
    );
  }

  function test_consentForDifferentOwnerReverts() external {
    // The record claims `defaultOwner` but consent is by a different bootstrap key: the recovered account mismatches.
    (, uint256 otherBootstrapKey) = makeAddrAndKey("otherBootstrap");
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(otherBootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    sipa.sweep(
      address(underlying), relayer, address(depositSubsidyManager), registrationData, consent, auth, _noWaiver()
    );
  }

  // ── fee-token mismatch (H5) ──

  function test_wrongFeeTokenReverts() external {
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPA sipa = _deployRegistrationSIPA(registrationData);
    other.mint(address(sipa), DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__FeeTokenMismatch.selector, address(other), address(underlying))
    );
    sipa.sweep(address(other), relayer, address(depositSubsidyManager), registrationData, consent, auth, _noWaiver());
  }

  // ── name mismatch: a claim for one name cannot register another ──

  function test_claimForDifferentNameReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    // Claim authorises a *different* name hash for this owner.
    DomainAuth memory auth = _domainAuth(keccak256("other.oxide.eth"), defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    sipa.sweep(
      address(underlying), relayer, address(depositSubsidyManager), registrationData, consent, auth, _noWaiver()
    );
  }

  // ── double register ──

  function test_sameNameByDifferentOwnerReverts() external {
    _sweepDefault(); // alice takes NAME_HASH

    (address bootstrap2, uint256 bootstrapKey2) = makeAddrAndKey("bootstrap2");
    address owner2 = accountFactory.predictAccountAddress(bootstrap2);
    bytes memory data2 = _registrationData(NAME_HASH, owner2);
    SIPA sipa2 = _deployAndFund(data2, DEPOSIT);
    bytes memory consent2 = _consentSig(bootstrapKey2, data2);
    DomainAuth memory auth2 = _domainAuth(NAME_HASH, owner2, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__NameHashAlreadyRegistered.selector);
    sipa2.sweep(address(underlying), relayer, address(depositSubsidyManager), data2, consent2, auth2, _noWaiver());
  }

  function test_sameOwnerTwiceReverts() external {
    _sweepDefault(); // defaultOwner now holds NAME_HASH

    bytes32 name2 = keccak256("second.oxide.eth");
    bytes memory data2 = _registrationData(name2, defaultOwner);
    SIPA sipa2 = _deployAndFund(data2, DEPOSIT);
    bytes memory consent2 = _consentSig(bootstrapKey, data2);
    DomainAuth memory auth2 = _domainAuth(name2, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__UserAlreadyExists.selector);
    sipa2.sweep(address(underlying), relayer, address(depositSubsidyManager), data2, consent2, auth2, _noWaiver());
  }

  // ── caller authentication ──

  function test_registerRejectsNonSIPACaller() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    // Calling register directly (this test contract is not a registry-deployed SIPA clone).
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__CallerNotSIPA.selector, address(this)));
    accountRegistry.register(address(underlying), registrationData, consent, auth, _noWaiver());
  }

  // ── floor ──

  function test_belowFloorReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    // One wei short of MIN + FEE.
    uint256 amount = REGISTRATION_MIN + REGISTRATION_FEE - 1;
    SIPA sipa = _deployAndFund(registrationData, amount);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.AccountRegistry__BalanceBelowFloor.selector, amount, REGISTRATION_MIN + REGISTRATION_FEE
      )
    );
    sipa.sweep(
      address(underlying), relayer, address(depositSubsidyManager), registrationData, consent, auth, _noWaiver()
    );
  }

  // ── waiver ──

  function test_validWaiverSkipsFee() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    FeeWaiver memory waiver = _waiver(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    uint256 depositFee = feeStore.depositFee(underlying);
    uint256 portalBefore = underlying.balanceOf(address(portal));
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), registrationData, consent, auth, waiver);

    // No fee reached the beneficiary; the whole deposit (less the pool deposit fee) bridged, and the name is
    // registered.
    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - depositFee);
  }

  function test_waiverStillEnforcesFloor() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    // Below the floor even with the fee waived (floor stays at REGISTRATION_MIN).
    uint256 amount = REGISTRATION_MIN - 1;
    SIPA sipa = _deployAndFund(registrationData, amount);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    FeeWaiver memory waiver = _waiver(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__BalanceBelowFloor.selector, amount, REGISTRATION_MIN)
    );
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), registrationData, consent, auth, waiver);
  }

  function test_forgedWaiverReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    (, uint256 attackerKey) = makeAddrAndKey("waiverForger");
    FeeWaiver memory waiver = _waiverSignedBy(attackerKey, NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__InvalidWaiverSignature.selector);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), registrationData, consent, auth, waiver);
  }

  function test_expiredWaiverReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    FeeWaiver memory waiver = _waiver(NAME_HASH, defaultOwner, nextNonce++, block.timestamp - 1);

    vm.expectRevert(Errors.AccountRegistry__WaiverExpired.selector);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), registrationData, consent, auth, waiver);
  }

  function test_replayedWaiverNonceReverts() external {
    uint256 waiverNonce = nextNonce++;

    // First registration consumes the waiver nonce.
    {
      bytes memory data1 = _registrationData(NAME_HASH, defaultOwner);
      SIPA sipa1 = _deployAndFund(data1, DEPOSIT);
      _sweepRegistration(
        sipa1,
        data1,
        _consentSig(bootstrapKey, data1),
        _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
        _waiver(NAME_HASH, defaultOwner, waiverNonce, _deadline())
      );
    }

    // A second registration reusing the same waiver nonce is rejected.
    (, uint256 bootstrapKey2) = makeAddrAndKey("bootstrap2");
    address owner2 = _ownerOf(bootstrapKey2);
    bytes32 name2 = keccak256("bob.oxide.eth");
    bytes memory data2 = _registrationData(name2, owner2);
    SIPA sipa2 = _deployAndFund(data2, DEPOSIT);
    FeeWaiver memory replayWaiver = _waiver(name2, owner2, waiverNonce, _deadline());

    vm.expectRevert(Errors.AccountRegistry__WaiverNonceAlreadyUsed.selector);
    _sweepRegistration(
      sipa2,
      data2,
      _consentSig(bootstrapKey2, data2),
      _domainAuth(name2, owner2, nextNonce++, _deadline()),
      replayWaiver
    );
  }

  // ── registrationData that does not hash to the SIPA's commitment ──

  function test_mismatchedRegistrationDataReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory other = _registrationData(keccak256("different"), defaultOwner);
    bytes memory consent = _consentSig(bootstrapKey, other);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.SIPA__RegistrationDataMismatch.selector);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), other, consent, auth, _noWaiver());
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
    uint256 id = accountRegistry.addBeneficiary(funder2);

    bytes memory registrationData = _registrationDataFull(
      NAME_HASH, defaultOwner, AccountRegistry.K1Point(G_X, G_Y), L2_ADDRESS, nameResolver, ROLLUP_VERSION, id
    );
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());

    assertEq(underlying.balanceOf(funder2), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
  }

  function test_unallowlistedBeneficiaryReverts() external {
    uint256 badId = 999; // never added to the allowlist
    bytes memory registrationData = _registrationDataFull(
      NAME_HASH, defaultOwner, AccountRegistry.K1Point(G_X, G_Y), L2_ADDRESS, nameResolver, ROLLUP_VERSION, badId
    );
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__BeneficiaryNotAllowlisted.selector, badId));
    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());
  }

  function test_swappedBeneficiaryIdOnFundedSIPAReverts() external {
    // A relayer tries to redirect the fee to a different allowlisted funder on the already-funded SIPA.
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner); // id 0
    SIPA sipa = _deployAndFund(registrationData, DEPOSIT);

    vm.prank(regDomainOwner);
    uint256 id2 = accountRegistry.addBeneficiary(makeAddr("funder2"));
    bytes memory swapped = _registrationDataFull(
      NAME_HASH, defaultOwner, AccountRegistry.K1Point(G_X, G_Y), L2_ADDRESS, nameResolver, ROLLUP_VERSION, id2
    );
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    // The funded SIPA committed to the id-0 record's hash, so swapped-id data never matches it.
    vm.expectRevert(Errors.SIPA__RegistrationDataMismatch.selector);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), swapped, consent, auth, _noWaiver());
  }

  function test_addBeneficiaryOnlyDomainOwner() external {
    vm.expectRevert(Errors.AccountRegistry__NotDomainOwner.selector);
    accountRegistry.addBeneficiary(makeAddr("funder2"));
  }
}
