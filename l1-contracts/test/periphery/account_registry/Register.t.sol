// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {Pool} from "@periphery/Pool.sol";
import {RegistrationTerms} from "@periphery/RegistrationTerms.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {FeeWaiver} from "@periphery/interfaces/IRegistrationTerms.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {Errors} from "@periphery/Errors.sol";
import {deployTestAccountRegistry} from "@test/helpers/TestAccountRegistry.sol";
import {MockVerifier} from "@test/periphery/account_registry/mocks/MockVerifier.sol";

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
    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());
  }

  function test_registersWritesRecordPaysFeeAndBridges() external {
    uint256 portalBefore = underlying.balanceOf(address(portal));
    uint256 depositFee = feeStore.depositFee(underlying);

    (SIPABase sipa,) = _sweepDefault();

    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    AccountRegistry.User memory u = accountRegistry.getUser(defaultOwner);
    assertEq(u.nameHash, NAME_HASH);
    assertEq(u.l2Address, L2_ADDRESS);
    assertEq(u.rollupVersion, ROLLUP_VERSION);
    assertEq(u.publicKey.x, G_X);
    assertEq(u.publicKey.y, G_Y);
    assertEq(u.resolver, nameResolver);

    assertEq(underlying.balanceOf(FEE_BENEFICIARY), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(relayer), depositFee);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - REGISTRATION_FEE - depositFee);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_bridgesRemainderToRecordRecipientCommitment() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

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

  function test_frontRunnerCannotBrickRegistration() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    (, uint256 attackerKey) = makeAddrAndKey("frontRunner");
    bytes memory forged = _consentSig(attackerKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    vm.expectRevert();
    _sweepRegistration(sipa, registrationData, forged, auth, _noWaiver());

    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory realAuth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    _sweepRegistration(sipa, registrationData, consent, realAuth, _noWaiver());
    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
  }

  function test_depositIntentCommittedToARecordRevertsWithoutRegistering() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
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

    vm.expectRevert(Errors.DepositSIPA__InvalidIntentDataLength.selector);
    deposit.sweep(address(underlying), relayer, address(depositSubsidyManager), registrationData, "");
    assertEq(accountRegistry.userByNameHash(NAME_HASH), address(0));
  }

  function test_swappedRoutingKeysOnFundedSIPARevert() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    AccountRegistry.RegistrationRecord memory r = _record(NAME_HASH, defaultOwner);
    r.l2Address = keccak256("attacker-l2");
    bytes memory swapped = abi.encode(r);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    _sweepRegistration(sipa, swapped, consent, auth, _noWaiver());
  }

  function test_swappedRoutingKeysOnAttackerSIPAFailConsent() external {
    AccountRegistry.RegistrationRecord memory r = _record(NAME_HASH, defaultOwner);
    r.l2Address = keccak256("attacker-l2");
    bytes memory swapped = abi.encode(r);
    SIPABase attackerSipa = _deployAndFund(swapped, DEPOSIT);

    bytes memory original = _registrationData(NAME_HASH, defaultOwner);
    assertNotEq(address(attackerSipa), address(_deployRegistrationSIPA(original)), "swapped record is a different SIPA");

    bytes memory victimConsent = _consentSig(bootstrapKey, original);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    _sweepRegistration(attackerSipa, swapped, victimConsent, auth, _noWaiver());
  }

  function test_consentByWrongKeyReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    (, uint256 attackerKey) = makeAddrAndKey("attacker");
    bytes memory forged = _consentSig(attackerKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    _sweepRegistration(sipa, registrationData, forged, auth, _noWaiver());
  }

  function test_consentForDifferentOwnerReverts() external {
    (, uint256 otherBootstrapKey) = makeAddrAndKey("otherBootstrap");
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(otherBootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert();
    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());
  }

  function test_claimForDifferentNameReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(keccak256("other.oxide.eth"), defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());
  }

  function test_sameNameByDifferentOwnerReverts() external {
    _sweepDefault();

    (, uint256 bootstrapKey2) = makeAddrAndKey("bootstrap2");
    address owner2 = _ownerOf(bootstrapKey2);
    bytes memory data2 = _registrationData(NAME_HASH, owner2);
    SIPABase sipa2 = _deployAndFund(data2, DEPOSIT);
    bytes memory consent2 = _consentSig(bootstrapKey2, data2);
    DomainAuth memory auth2 = _domainAuth(NAME_HASH, owner2, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__NameHashAlreadyRegistered.selector);
    _sweepRegistration(sipa2, data2, consent2, auth2, _noWaiver());
  }

  function test_sameOwnerTwiceReverts() external {
    _sweepDefault();

    bytes32 name2 = keccak256("second.oxide.eth");
    bytes memory data2 = _registrationData(name2, defaultOwner);
    SIPABase sipa2 = _deployAndFund(data2, DEPOSIT);
    bytes memory consent2 = _consentSig(bootstrapKey, data2);
    DomainAuth memory auth2 = _domainAuth(name2, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__UserAlreadyExists.selector);
    _sweepRegistration(sipa2, data2, consent2, auth2, _noWaiver());
  }

  function test_mismatchedRegistrationDataReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory other = _registrationData(keccak256("different"), defaultOwner);
    bytes memory consent = _consentSig(bootstrapKey, other);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    _sweepRegistration(sipa, other, consent, auth, _noWaiver());
  }

  function test_swappedBeneficiaryIdOnFundedSIPAReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    AccountRegistry.RegistrationRecord memory r = _record(NAME_HASH, defaultOwner);
    r.beneficiaryId = 999;
    bytes memory swapped = abi.encode(r);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    _sweepRegistration(sipa, swapped, consent, auth, _noWaiver());
  }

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

    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    assertEq(defaultOwner.codehash, codeHashBefore, "account not redeployed");
  }

  function test_validWaiverSkipsFee() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    uint256 waiverNonce = nextNonce++;
    FeeWaiver memory waiver = _waiver(NAME_HASH, defaultOwner, waiverNonce, _deadline());

    uint256 depositFee = feeStore.depositFee(underlying);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.expectEmit(true, true, false, true, address(registrationTerms));
    emit RegistrationTerms.FeeWaived(defaultOwner, NAME_HASH, waiverNonce, waiver.deadline);
    _sweepRegistration(sipa, registrationData, consent, auth, waiver);

    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - depositFee);
    assertTrue(registrationTerms.usedWaiverNonces(waiverNonce));
  }

  function test_waiverStillEnforcesFloor() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    uint256 amount = REGISTRATION_MIN - 1;
    SIPABase sipa = _deployAndFund(registrationData, amount);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    FeeWaiver memory waiver = _waiver(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(Errors.RegistrationTerms__BalanceBelowFloor.selector, amount, REGISTRATION_MIN)
    );
    _sweepRegistration(sipa, registrationData, consent, auth, waiver);
  }

  function test_forgedWaiverReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    (, uint256 forgerKey) = makeAddrAndKey("waiverForger");
    FeeWaiver memory waiver = _waiverSignedBy(forgerKey, NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.RegistrationTerms__InvalidWaiverSignature.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, waiver);
  }

  function test_waiverForAnotherNameReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    FeeWaiver memory waiver = _waiver(keccak256("bob.oxide.eth"), defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.RegistrationTerms__InvalidWaiverSignature.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, waiver);
  }

  function test_expiredWaiverReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    FeeWaiver memory waiver = _waiver(NAME_HASH, defaultOwner, nextNonce++, block.timestamp - 1);

    vm.expectRevert(Errors.RegistrationTerms__WaiverExpired.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, waiver);
  }

  function test_replayedWaiverNonceReverts() external {
    uint256 waiverNonce = nextNonce++;
    bytes memory data1 = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa1 = _deployAndFund(data1, DEPOSIT);
    _sweepRegistration(
      sipa1,
      data1,
      _consentSig(bootstrapKey, data1),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _waiver(NAME_HASH, defaultOwner, waiverNonce, _deadline())
    );

    (, uint256 bootstrapKey2) = makeAddrAndKey("bootstrap2");
    address owner2 = _ownerOf(bootstrapKey2);
    bytes32 name2 = keccak256("bob.oxide.eth");
    bytes memory data2 = _registrationData(name2, owner2);
    SIPABase sipa2 = _deployAndFund(data2, DEPOSIT);

    vm.expectRevert(Errors.RegistrationTerms__WaiverNonceAlreadyUsed.selector);
    _sweepRegistration(
      sipa2,
      data2,
      _consentSig(bootstrapKey2, data2),
      _domainAuth(name2, owner2, nextNonce++, _deadline()),
      _waiver(name2, owner2, waiverNonce, _deadline())
    );
  }

  function test_resweepAfterRegistrationReverts() external {
    (SIPABase sipa, bytes memory registrationData) = _sweepDefault();

    underlying.mint(address(sipa), DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.AccountRegistry__NameHashAlreadyRegistered.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());
  }

  function test_sweepRevertsUntilRegistrationTermsSet() external {
    AccountRegistry bareRegistry = deployTestAccountRegistry(new MockVerifier(), OWNER);
    vm.prank(OWNER);
    bareRegistry.addSIPAImplementation(registrationSIPAImplementation);
    Pool barePool = new Pool(IRollup(address(rollup)), OWNER, address(bareRegistry));

    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = SIPABase(
      bareRegistry.deploySIPAContract(
        registrationSIPAImplementation,
        keccak256(registrationData),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(barePool),
        address(feeStore),
        true
      )
    );
    underlying.mint(address(sipa), DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(Errors.RegistrationSIPA__TermsNotSet.selector);
    _sweepRegistration(sipa, registrationData, consent, auth, _noWaiver());
  }
}
