// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "@test/periphery/registration/RegistrationTestBase.sol";
import {MetadataV2Registry, MetadataV2Controller} from "@test/periphery/MetadataV2.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {UpdateMetadataSIPA, METADATA_UPDATE_SWEEP_FEE} from "@periphery/UpdateMetadataSIPA.sol";
import {MetadataUpdateIntent} from "@periphery/interfaces/IAccountMetadataController.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Errors} from "@periphery/Errors.sol";

contract MetadataV2Test is RegistrationTestBase {
  MetadataV2Registry internal destination;
  UpdateMetadataSIPA internal implementation;
  bytes32 internal constant TAG = keccak256("migration");

  function setUp() public override {
    super.setUp();
    accountFactory.deploy(bootstrap);
    vm.prank(address(registrationController));
    nameRegistry.claimName(
      NAME_HASH, defaultOwner, _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days)
    );
    destination = new MetadataV2Registry(nameRegistry);
    registrationController = new MetadataV2Controller(
      nameRegistry, sipaFactory, accountFactory, namePortal, IERC20(address(underlying)), 0, 0, FEE_BENEFICIARY
    );
    implementation = new UpdateMetadataSIPA(
      IOxidePortal(address(portal)), INameRegistry(address(nameRegistry)), METADATA_UPDATE_SWEEP_FEE
    );
    vm.startPrank(OWNER);
    nameRegistry.updateAccountMetadataRegistry(address(destination));
    nameRegistry.updateRegistrationController(address(registrationController));
    sipaFactory.bless(address(implementation));
    vm.stopPrank();
  }

  function _destinationRecord() internal view returns (AccountMetadataRegistry.UserRecord memory) {
    return _record(AccountMetadataRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION);
  }

  function _prepare(bytes memory metadata)
    internal
    returns (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs)
  {
    data = abi.encode(
      MetadataUpdateIntent({
        owner: defaultOwner,
        metadataRegistry: address(destination),
        metadata: metadata,
        expectedStateHash: registrationController.metadataStateHash(defaultOwner),
        rollupVersion: ROLLUP_VERSION,
        namePortal: address(0),
        namePortalRecipient: bytes32(0),
        recipientCommitment: RECIPIENT_COMMITMENT
      })
    );
    sipa = UpdateMetadataSIPA(
      sipaFactory.deploySIPA(address(implementation), keccak256(data), regRecovery, ROLLUP_VERSION, false)
    );
    bytes32 domain = keccak256(
      abi.encode(EIP712_DOMAIN_TYPEHASH, keccak256("OxideAccount"), keccak256("1"), block.chainid, defaultOwner)
    );
    bytes32 challenge = keccak256(
      abi.encodePacked(
        "\x19\x01",
        domain,
        keccak256(
          abi.encode(
            keccak256("PersonalSign(bytes prefixed)"), registrationController.metadataUpdateDigest(data, address(sipa))
          )
        )
      )
    );
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(bootstrapKey, challenge);
    proofs = abi.encode(abi.encodePacked(r, s, v));
    underlying.mint(address(sipa), 10 ether);
  }

  function test_versionedWriteAndCompleteStateHash() public {
    assertEq(registrationController.metadataStateHash(defaultOwner), bytes32(0));
    bytes memory metadata = abi.encode(uint256(2), _destinationRecord(), TAG);
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _prepare(metadata);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertEq(destination.migrationTags(defaultOwner), TAG);
    assertEq(registrationController.metadataStateHash(defaultOwner), keccak256(metadata));
    assertEq(abi.encode(destination.getUserRecord(defaultOwner)), abi.encode(_destinationRecord()));
  }

  function test_rejectsCurrentSchema() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _prepare(abi.encode(_destinationRecord()));
    vm.expectRevert();
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(destination.hasUserRecord(defaultOwner));
    assertFalse(sipa.swept());
  }

  function test_rejectsWrongVersion() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) =
      _prepare(abi.encode(uint256(1), _destinationRecord(), TAG));
    vm.expectRevert(MetadataV2Registry.WrongSchemaVersion.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
  }

  function test_rejectsRecordRollupVersionMismatch() public {
    AccountMetadataRegistry.UserRecord memory record =
      _record(AccountMetadataRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION + 1);
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _prepare(abi.encode(uint256(2), record, TAG));
    vm.expectRevert(Errors.SIPA__RollupVersionMismatch.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(destination.hasUserRecord(defaultOwner));
    assertFalse(sipa.swept());
  }

  function test_tagChangeInvalidatesPreparedConsent() public {
    vm.prank(defaultOwner);
    destination.setVersionedRecord(defaultOwner, 2, _destinationRecord(), TAG);
    bytes32 beforeHash = registrationController.metadataStateHash(defaultOwner);
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) =
      _prepare(abi.encode(uint256(2), _destinationRecord(), TAG));
    vm.prank(defaultOwner);
    destination.setVersionedRecord(defaultOwner, 2, _destinationRecord(), bytes32(uint256(123)));
    assertNotEq(registrationController.metadataStateHash(defaultOwner), beforeHash);
    vm.expectRevert(Errors.MetadataUpdate__StaleRecord.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(sipa.swept());
    assertEq(underlying.balanceOf(address(sipa)), 10 ether);
  }
}
