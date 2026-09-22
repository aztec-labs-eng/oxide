// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {UpdateMetadataSIPAFixture} from "@test/periphery/UpdateMetadataSIPAFixture.sol";
import {MetadataV2Registry, MetadataV2Controller} from "@test/periphery/MetadataV2.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {UpdateMetadataSIPA, METADATA_UPDATE_SWEEP_FEE} from "@periphery/UpdateMetadataSIPA.sol";
import {MetadataUpdateIntent} from "@periphery/interfaces/IAccountMetadataController.sol";
import {INamePortal} from "@periphery/interfaces/INamePortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Errors} from "@periphery/Errors.sol";

contract MetadataV2Test is UpdateMetadataSIPAFixture {
  MetadataV2Registry internal v2Destination;
  bytes32 internal constant TAG = keccak256("migration");

  function setUp() public override {
    super.setUp();
    v2Destination = new MetadataV2Registry(nameRegistry);
    destination = AccountMetadataRegistry(address(v2Destination));
    registrationController = new MetadataV2Controller(
      nameRegistry, sipaFactory, accountFactory, namePortal, IERC20(address(underlying)), 0, 0, FEE_BENEFICIARY
    );
    vm.startPrank(OWNER);
    nameRegistry.updateAccountMetadataRegistry(address(destination));
    nameRegistry.updateRegistrationController(address(registrationController));
    vm.stopPrank();
  }

  function _destinationRecord() internal view returns (AccountMetadataRegistry.UserRecord memory) {
    return _record(AccountMetadataRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION);
  }

  function _prepare(bytes memory metadata)
    internal
    returns (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs)
  {
    MetadataUpdateIntent memory intent = _intent();
    intent.metadata = metadata;
    return _fund(intent, 10 ether);
  }

  function test_versionedWriteAndCompleteStateHash() public {
    assertEq(registrationController.metadataStateHash(defaultOwner), bytes32(0));
    bytes memory metadata = abi.encode(uint256(2), _destinationRecord(), TAG);
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _prepare(metadata);
    vm.expectCall(
      address(namePortal), abi.encodeCall(INamePortal.notify, (defaultOwner, NAME_PORTAL_RECIPIENT, ROLLUP_VERSION))
    );
    vm.expectCall(
      address(portal), abi.encodeCall(OxidePortal.deposit, (RECIPIENT_COMMITMENT, 10 ether - METADATA_UPDATE_SWEEP_FEE))
    );
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertEq(v2Destination.migrationTags(defaultOwner), TAG);
    assertEq(registrationController.metadataStateHash(defaultOwner), keccak256(metadata));
    assertEq(abi.encode(v2Destination.getUserRecord(defaultOwner)), abi.encode(_destinationRecord()));
  }

  function test_updateExistingVersionedRecord() public {
    bytes memory first = abi.encode(uint256(2), _destinationRecord(), TAG);
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _prepare(first);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertEq(registrationController.metadataStateHash(defaultOwner), keccak256(first));

    bytes32 secondTag = keccak256("second-migration");
    AccountMetadataRegistry.UserRecord memory updated =
      _record(AccountMetadataRegistry.K1Point(G_X, G_Y), bytes32(uint256(123)), resolverOperatorAddr, ROLLUP_VERSION);
    bytes memory second = abi.encode(uint256(2), updated, secondTag);
    (UpdateMetadataSIPA nextSipa, bytes memory nextData, bytes memory nextProofs) = _prepare(second);
    nextSipa.sweep(address(underlying), relayer, nextData, nextProofs);

    assertEq(v2Destination.migrationTags(defaultOwner), secondTag);
    assertNotEq(v2Destination.migrationTags(defaultOwner), TAG);
    assertEq(keccak256(abi.encode(v2Destination.getUserRecord(defaultOwner))), keccak256(abi.encode(updated)));
    assertNotEq(
      keccak256(abi.encode(v2Destination.getUserRecord(defaultOwner))), keccak256(abi.encode(_destinationRecord()))
    );
    assertEq(registrationController.metadataStateHash(defaultOwner), keccak256(second));
  }

  function test_rejectsCurrentSchema() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _prepare(abi.encode(_destinationRecord()));
    vm.expectRevert(MetadataV2Controller.WrongSchemaEncoding.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(v2Destination.hasUserRecord(defaultOwner));
    assertFalse(sipa.swept());
  }

  function test_rejectsWrongVersion() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) =
      _prepare(abi.encode(uint256(1), _destinationRecord(), TAG));
    vm.expectRevert(MetadataV2Registry.WrongSchemaVersion.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(v2Destination.hasUserRecord(defaultOwner));
    assertFalse(sipa.swept());
  }

  function test_rejectsRecordRollupVersionMismatch() public {
    AccountMetadataRegistry.UserRecord memory record =
      _record(AccountMetadataRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION + 1);
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _prepare(abi.encode(uint256(2), record, TAG));
    vm.expectRevert(Errors.SIPA__RollupVersionMismatch.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(v2Destination.hasUserRecord(defaultOwner));
    assertFalse(sipa.swept());
  }

  function test_tagChangeInvalidatesPreparedConsent() public {
    vm.prank(defaultOwner);
    v2Destination.setVersionedRecord(defaultOwner, 2, _destinationRecord(), TAG);
    bytes32 beforeHash = registrationController.metadataStateHash(defaultOwner);
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) =
      _prepare(abi.encode(uint256(2), _destinationRecord(), TAG));
    vm.prank(defaultOwner);
    v2Destination.setVersionedRecord(defaultOwner, 2, _destinationRecord(), bytes32(uint256(123)));
    assertNotEq(registrationController.metadataStateHash(defaultOwner), beforeHash);
    vm.expectRevert(Errors.MetadataUpdate__StaleRecord.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(sipa.swept());
    assertEq(underlying.balanceOf(address(sipa)), 10 ether);
  }
}
