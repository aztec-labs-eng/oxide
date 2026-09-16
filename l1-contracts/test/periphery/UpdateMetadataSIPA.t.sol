// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {UpdateMetadataSIPA, METADATA_UPDATE_SWEEP_FEE} from "@periphery/UpdateMetadataSIPA.sol";
import {MetadataUpdateIntent} from "@periphery/interfaces/IAccountMetadataController.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {INamePortal} from "@periphery/interfaces/INamePortal.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {OxideAccount} from "@periphery/OxideAccount.sol";
import {Errors} from "@periphery/Errors.sol";
import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {console2} from "forge-std/console2.sol";

abstract contract UpdateMetadataSIPAFixture is SweepGasFixture {
  UpdateMetadataSIPA internal updateImplementation;
  AccountMetadataRegistry internal destination;
  OxideAccount internal account;
  DepositSubsidyManager internal manager;

  function setUp() public virtual override {
    super.setUp();
    account = OxideAccount(payable(accountFactory.deploy(bootstrap)));
    destination = AccountMetadataRegistry(nameRegistry.accountMetadataRegistry());
    updateImplementation = new UpdateMetadataSIPA(IDepositPool(address(pool)), METADATA_UPDATE_SWEEP_FEE);
    vm.prank(OWNER);
    sipaFactory.bless(address(updateImplementation));
    vm.prank(address(registrationController));
    nameRegistry.claimName(
      NAME_HASH, defaultOwner, _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days)
    );
    manager = new DepositSubsidyManager(
      OWNER, address(portal), AggregatorV3Interface(address(new MockV3Aggregator(8, PRICED_FEED_ANSWER))), sipaFactory
    );
    underlying.mint(address(manager), 1000 ether);
    vm.prank(OWNER);
    manager.setDepositConfig(PRICED_MIN_PROFIT, type(uint128).max, PRICED_MIN_PROFIT);
    vm.fee(PRICED_BASEFEE);
    vm.txGasPrice(PRICED_BASEFEE);
  }

  function _intent() internal view returns (MetadataUpdateIntent memory) {
    return MetadataUpdateIntent({
      owner: defaultOwner,
      metadataRegistry: address(destination),
      metadata: abi.encode(
        _record(AccountMetadataRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION)
      ),
      expectedStateHash: registrationController.metadataStateHash(defaultOwner),
      rollupVersion: ROLLUP_VERSION,
      namePortal: address(namePortal),
      namePortalRecipient: NAME_PORTAL_RECIPIENT,
      recipientCommitment: RECIPIENT_COMMITMENT
    });
  }

  function _challenge(bytes memory data, address caller) internal view returns (bytes32) {
    bytes32 domain = keccak256(
      abi.encode(EIP712_DOMAIN_TYPEHASH, keccak256("OxideAccount"), keccak256("1"), block.chainid, defaultOwner)
    );
    return keccak256(
      abi.encodePacked(
        "\x19\x01",
        domain,
        keccak256(
          abi.encode(
            keccak256("PersonalSign(bytes prefixed)"), registrationController.metadataUpdateDigest(data, caller)
          )
        )
      )
    );
  }

  function _signature(bytes memory data, address caller) internal view returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(bootstrapKey, _challenge(data, caller));
    return abi.encodePacked(r, s, v);
  }

  function _installPasskey(uint256 key) internal {
    (uint256 x, uint256 y) = vm.publicKeyP256(key);
    vm.prank(address(account));
    account.addAuthKey(OxideAccount.R1Key(bytes32(x), bytes32(y)), "");
  }

  function _passkeySignature(bytes32 challenge) internal pure returns (bytes memory) {
    WebAuthn.WebAuthnAuth memory auth;
    auth.clientDataJSON =
      string.concat('{"type":"webauthn.get","challenge":"', Base64.encodeURL(abi.encodePacked(challenge)), '"}');
    auth.typeIndex = 1;
    auth.challengeIndex = 23;
    auth.authenticatorData = abi.encodePacked(keccak256("rpIdHash"), bytes1(0x05), bytes4(0));
    (auth.r, auth.s) =
      vm.signP256(12_345, sha256(abi.encodePacked(auth.authenticatorData, sha256(bytes(auth.clientDataJSON)))));
    if (uint256(auth.s) > P256_N / 2) auth.s = bytes32(P256_N - uint256(auth.s));
    return abi.encodePacked(
      bytes32(0),
      abi.encode(auth.r, auth.s, auth.challengeIndex, auth.typeIndex, auth.authenticatorData, auth.clientDataJSON)
    );
  }

  function _fund(MetadataUpdateIntent memory intent, uint256 amount)
    internal
    returns (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs)
  {
    data = abi.encode(intent);
    sipa = UpdateMetadataSIPA(
      sipaFactory.deploySIPA(address(updateImplementation), keccak256(data), regRecovery, ROLLUP_VERSION, false)
    );
    underlying.mint(address(sipa), amount);
    proofs = abi.encode(_signature(data, address(sipa)));
  }
}

contract UpdateMetadataSIPATest is UpdateMetadataSIPAFixture {
  function test_updateNotifyDeposit() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(_intent(), 10 ether);
    uint256 escrowBefore = underlying.balanceOf(address(portal));
    vm.expectCall(
      address(namePortal), abi.encodeCall(INamePortal.notify, (defaultOwner, NAME_PORTAL_RECIPIENT, ROLLUP_VERSION))
    );
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertTrue(sipa.swept());
    assertTrue(destination.hasUserRecord(defaultOwner));
    assertEq(underlying.balanceOf(address(sipa)), 0);
    assertEq(underlying.balanceOf(relayer), METADATA_UPDATE_SWEEP_FEE);
    assertEq(underlying.balanceOf(address(portal)) - escrowBefore, 10 ether - METADATA_UPDATE_SWEEP_FEE);
    assertEq(nameRegistry.nameOf(defaultOwner), NAME_HASH);
  }

  function test_withoutNotification() public {
    MetadataUpdateIntent memory intent = _intent();
    intent.namePortal = address(0);
    intent.namePortalRecipient = bytes32(0);
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(intent, 10 ether);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertTrue(destination.hasUserRecord(defaultOwner));
  }

  function test_notificationFailureRollsBackRecordAndSweep() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(_intent(), 10 ether);
    vm.mockCallRevert(address(namePortal), abi.encodeWithSelector(INamePortal.notify.selector), hex"1234");
    vm.expectRevert(bytes(hex"1234"));
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(destination.hasUserRecord(defaultOwner));
    assertFalse(sipa.swept());
    assertEq(underlying.balanceOf(address(sipa)), 10 ether);
  }

  function test_insufficientDepositRollsBackRecordAndNotification() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(_intent(), METADATA_UPDATE_SWEEP_FEE);
    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.Pool__DepositBelowFee.selector, METADATA_UPDATE_SWEEP_FEE, METADATA_UPDATE_SWEEP_FEE
      )
    );
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(destination.hasUserRecord(defaultOwner));
    assertFalse(sipa.swept());
    assertEq(underlying.balanceOf(address(sipa)), METADATA_UPDATE_SWEEP_FEE);
  }

  function test_duplicateSweepRejected() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(_intent(), 10 ether);
    sipa.sweep(address(underlying), relayer, data, proofs);
    underlying.mint(address(sipa), 1 ether);
    vm.expectRevert(Errors.SIPA__AlreadySwept.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
  }

  function test_changedRegistryRejectsPreparedSweep() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(_intent(), 10 ether);
    AccountMetadataRegistry replacement = new AccountMetadataRegistry(nameRegistry);
    vm.prank(OWNER);
    nameRegistry.updateAccountMetadataRegistry(address(replacement));
    vm.expectRevert(Errors.MetadataUpdate__WrongRegistry.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(sipa.swept());
  }
}

abstract contract UpdateMetadataSIPAGasFixture is UpdateMetadataSIPAFixture {
  UpdateMetadataSIPA internal sipa;
  bytes internal data;
  bytes internal proofs;

  function _prepareSweep(bool passkey) internal {
    if (passkey) _installPasskey(12_345);
    (sipa, data, proofs) = _fund(_intent(), 10 ether);
    if (passkey) proofs = abi.encode(_passkeySignature(_challenge(data, address(sipa))));
  }

  function _measure() internal {
    bytes memory callData = abi.encodeCall(
      DepositSubsidyManager.sweepForSubsidy, (ISIPA(address(sipa)), address(underlying), relayer, data, proofs)
    );
    uint256 subsidy = manager.sweepForSubsidy(ISIPA(address(sipa)), address(underlying), relayer, data, proofs);
    uint256 chainGas = _lastCallChainCost(callData);
    console2.log("metadata sweep chain gas", chainGas);
    assertGt(subsidy, 0);
    assertLe(chainGas, manager.SWEEP_GAS_METADATA_UPDATE_CEILING());
    assertEq(underlying.balanceOf(relayer), METADATA_UPDATE_SWEEP_FEE + subsidy);
  }
}

contract UpdateMetadataSIPABootstrapGasTest is UpdateMetadataSIPAGasFixture {
  function setUp() public override {
    super.setUp();
    _prepareSweep(false);
  }

  function test_priceBootstrapSweep() public {
    _measure();
  }
}

contract UpdateMetadataSIPAPasskeyGasTest is UpdateMetadataSIPAGasFixture {
  function setUp() public override {
    super.setUp();
    _prepareSweep(true);
  }

  function test_pricePasskeySweep() public {
    _measure();
  }
}
