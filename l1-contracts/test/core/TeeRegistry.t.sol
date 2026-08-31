// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TeeRegistry} from "@core/TeeRegistry.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {INitroValidator, TEERegistrationLib} from "@core/lib/TEERegistrationLib.sol";
import {TestCertManager} from "@test/fixtures/TestCertManager.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IHaveVersion, IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {Test, stdJson} from "forge-std/Test.sol";
import {MockInbox} from "@test/fixtures/MockInbox.sol";
import {MockRegistry} from "@test/fixtures/MockRegistry.sol";
import {MockRollup} from "@test/fixtures/MockRollup.sol";
import {NitroValidator as OxideNitroValidator} from "@core/lib/NitroValidator.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@core/lib/Errors.sol";

interface ITestNitroValidator is INitroValidator {
  function decodeAttestationTbs(bytes memory attestation)
    external
    pure
    returns (bytes memory attestationTbs, bytes memory signature);
}

contract TeeRegistryTest is Test {
  using stdJson for string;

  bytes32 internal constant L2_MIRROR = bytes32(uint256(0x4a12));
  uint256 internal constant ROLLUP_VERSION = 7;
  address internal constant OWNER = address(0x0FFE);
  address internal constant USER = address(0xA11CE);
  bytes32 internal constant MSG_KEY = bytes32(uint256(0xAB));
  uint256 internal constant MSG_INDEX = 42;

  TeeRegistry internal registry;
  MockInbox internal inbox;
  MockRegistry internal rollupRegistry;
  ICertManager internal testCertManager;
  ITestNitroValidator internal nitroValidator;

  // Loaded from summary.json in setUp.
  bytes32 internal teePubKeyX;
  bytes32 internal teePubKeyY;
  address internal teeEthAddress;
  bytes32 internal encPubKeyX;
  bytes32 internal encPubKeyY;
  bytes internal pcr0;
  bytes32 internal pcr0Hash;
  uint256 internal attestationTimestamp;
  uint256 internal cabundleCount;
  bytes32 internal rootCertHash;

  function setUp() public {
    string memory summary = vm.readFile("test/fixtures/test_attestation/summary.json");
    teePubKeyX = summary.readBytes32(".teePubKeyX");
    teePubKeyY = summary.readBytes32(".teePubKeyY");
    teeEthAddress = summary.readAddress(".teeEthAddress");
    encPubKeyX = summary.readBytes32(".encPubKeyX");
    encPubKeyY = summary.readBytes32(".encPubKeyY");
    pcr0 = summary.readBytes(".pcr0");
    pcr0Hash = keccak256(pcr0);
    attestationTimestamp = vm.parseUint(summary.readString(".timestampMillis")) / 1000;
    cabundleCount = summary.readUint(".cabundleCount");
    rootCertHash = summary.readBytes32(".rootCertHash");

    // Warp inside the cert validity window — the gen script issues certs valid `now ± a few
    // years` from script-run time, so the attestation timestamp itself is a safe choice.
    vm.warp(attestationTimestamp);

    string memory rootArgs = vm.readFile("test/fixtures/test_attestation/root_args.json");
    testCertManager = new TestCertManager(_readRootArgs(rootArgs));
    nitroValidator = ITestNitroValidator(address(new OxideNitroValidator(testCertManager)));

    inbox = new MockInbox();
    MockRollup rollup = new MockRollup();
    rollup.setInbox(IInbox(address(inbox)));
    rollupRegistry = new MockRegistry();
    rollupRegistry.setRollup(ROLLUP_VERSION, IHaveVersion(address(rollup)));

    registry = _newRegistry(testCertManager, nitroValidator, L2_MIRROR);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // constructor
  // ──────────────────────────────────────────────────────────────────────────

  function test_GivenZeroCertManager_WhenDeployed_ThenReverts() external {
    vm.expectRevert(Errors.TeeRegistry__ZeroCertManager.selector);
    _newRegistry(ICertManager(address(0)), nitroValidator, L2_MIRROR);
  }

  function test_GivenZeroNitroValidator_WhenDeployed_ThenReverts() external {
    vm.expectRevert(Errors.TeeRegistry__ZeroNitroValidator.selector);
    _newRegistry(testCertManager, INitroValidator(address(0)), L2_MIRROR);
  }

  function test_GivenValidatorBuiltOnAnotherCertManager_WhenDeployed_ThenReverts() external {
    ICertManager otherCertManager =
      new TestCertManager(_readRootArgs(vm.readFile("test/fixtures/test_attestation/root_args.json")));

    vm.expectRevert(Errors.TeeRegistry__CertManagerMismatch.selector);
    _newRegistry(otherCertManager, nitroValidator, L2_MIRROR);
  }

  function test_GivenRollupWithoutInbox_WhenDeployed_ThenReverts() external {
    MockRegistry emptyRegistry = new MockRegistry();
    emptyRegistry.setRollup(ROLLUP_VERSION, IHaveVersion(address(new MockRollup())));
    rollupRegistry = emptyRegistry;

    vm.expectRevert(Errors.TeeRegistry__ZeroInbox.selector);
    _newRegistry(testCertManager, nitroValidator, L2_MIRROR);
  }

  function test_GivenZeroL2Mirror_WhenDeployed_ThenReverts() external {
    vm.expectRevert(Errors.TeeRegistry__ZeroL2Mirror.selector);
    _newRegistry(testCertManager, nitroValidator, bytes32(0));
  }

  // ──────────────────────────────────────────────────────────────────────────
  // approveTeePcr0
  // ──────────────────────────────────────────────────────────────────────────

  function test_GivenOwner_WhenApproveTeePcr0IsCalled_ThenPcr0IsApproved() external {
    assertFalse(registry.$approvedTeePcr0(pcr0Hash));

    vm.expectEmit(true, false, false, false, address(registry));
    emit TEERegistrationLib.TEEPcr0Approved(pcr0Hash);

    _approvePcr0();

    assertTrue(registry.$approvedTeePcr0(pcr0Hash));
  }

  function test_GivenNonOwner_WhenApproveTeePcr0IsCalled_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, USER));
    vm.prank(USER);
    registry.approveTeePcr0(pcr0Hash);
  }

  function test_GivenZeroPcr0Hash_WhenApproveTeePcr0IsCalled_ThenReverts() external {
    vm.expectRevert(Errors.TEERegistration__ZeroTEEPcr0Hash.selector);
    vm.prank(OWNER);
    registry.approveTeePcr0(bytes32(0));
  }

  function test_GivenDebugModePcr0Hash_WhenApproveTeePcr0IsCalled_ThenReverts() external {
    vm.expectRevert(Errors.TEERegistration__DebugModeTEEPcr0Hash.selector);
    vm.prank(OWNER);
    registry.approveTeePcr0(keccak256(new bytes(48)));
  }

  // ──────────────────────────────────────────────────────────────────────────
  // registerTee / isTeeActive
  // ──────────────────────────────────────────────────────────────────────────

  function test_GivenApprovedPcr0_WhenRegisterTeeIsCalled_ThenTeeIsBoundAndMessageIsSent() external {
    assertFalse(registry.isTeeActive(teeEthAddress));

    _approvePcr0();
    _stageCabundle();
    (bytes memory tbs, bytes memory signature) = _readAttestation();
    inbox.primeNext(MSG_KEY, MSG_INDEX);

    vm.expectEmit(true, true, true, true, address(registry));
    emit TEERegistrationLib.TEEAdded(teeEthAddress, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY, MSG_KEY, MSG_INDEX);

    vm.prank(USER);
    (bytes32 key, uint256 index) = registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);

    assertEq(key, MSG_KEY);
    assertEq(index, MSG_INDEX);
    assertTrue(registry.isTeeActive(teeEthAddress));
    assertFalse(registry.isTeeActive(address(0xB12)));
    (bytes32 boundPcr0, TEERegistrationLib.TEEKeys memory keys) = registry.$teeBindings(teeEthAddress);
    assertEq(boundPcr0, pcr0Hash);
    assertEq(keys.pubKeyX, teePubKeyX);
    assertEq(keys.pubKeyY, teePubKeyY);
    assertEq(keys.encPubKeyX, encPubKeyX);
    assertEq(keys.encPubKeyY, encPubKeyY);
    _assertLastMessage(
      Hash.sha256ToField(abi.encodeWithSignature("register_signer(bytes32,bytes32)", teePubKeyX, teePubKeyY))
    );
  }

  function test_GivenFullyStagedAttestation_WhenRegisterTeeIsCalled_ThenTeeIsRegistered() external {
    assertFalse(registry.isTeeActive(teeEthAddress));

    _approvePcr0();
    bytes32 leafParentHash = _stageCabundle();
    bytes32 leafCertHash = _stageLeaf(leafParentHash);
    _stageAttestation(leafCertHash);

    (bytes memory tbs, bytes memory signature) = _readAttestation();
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);

    assertTrue(registry.isTeeActive(teeEthAddress));
  }

  function test_GivenPcr0IsNotApproved_WhenRegisterTeeIsCalled_ThenReverts() external {
    _stageCabundle();
    (bytes memory tbs, bytes memory signature) = _readAttestation();

    vm.expectRevert(abi.encodeWithSelector(Errors.TEERegistration__UnapprovedTEEPcr0.selector, pcr0Hash));
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenAttestationIsStale_WhenRegisterTeeIsCalled_ThenReverts() external {
    _approvePcr0();
    _stageCabundle();

    // Warp past `attestationTimestamp + TEE_ATTESTATION_MAX_AGE` so the attestation is older than the registry
    // allows.
    vm.warp(attestationTimestamp + registry.TEE_ATTESTATION_MAX_AGE() + 1);

    (bytes memory tbs, bytes memory signature) = _readAttestation();
    vm.expectRevert(Errors.TEERegistration__StaleTEEAttestation.selector);
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenTeeIsAlreadyRegistered_WhenRegisterTeeIsCalled_ThenReverts() external {
    _approvePcr0();
    _stageCabundle();
    (bytes memory tbs, bytes memory signature) = _readAttestation();
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);

    vm.expectRevert(Errors.TEERegistration__AlreadyRegistered.selector);
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // helpers
  // ──────────────────────────────────────────────────────────────────────────

  function _newRegistry(ICertManager _certManager, INitroValidator _validator, bytes32 _l2Mirror)
    internal
    returns (TeeRegistry)
  {
    return new TeeRegistry(
      OWNER, _certManager, _validator, IRegistry(address(rollupRegistry)), ROLLUP_VERSION, _l2Mirror
    );
  }

  function _approvePcr0() internal {
    vm.prank(OWNER);
    registry.approveTeePcr0(pcr0Hash);
  }

  /// @dev Pre-cache each cabundle entry via `verifyTeeCACert` so the eventual `registerTee` call doesn't redo
  ///      the (expensive) ASN.1 + ECDSA384 walk. Optional — `registerTee` would verify them inline anyway — but
  ///      staging cuts test runtime by ~20×. Returns the hash of the last cabundle entry, which is what callers
  ///      pass to `verifyTeeClientCert` for the leaf (the leaf is signed by the last cabundle entry).
  function _stageCabundle() internal returns (bytes32 parentHash) {
    parentHash = rootCertHash;
    for (uint256 i = 0; i < cabundleCount; i++) {
      parentHash = registry.verifyTeeCACert(vm.readFileBinary(_cabundlePath(i)), parentHash);
    }
  }

  /// @dev Stage the leaf cert too — only callable after `_stageCabundle()`. Pass the parent hash returned by
  ///      `_stageCabundle()` (i.e. `keccak256(lastIntermediate)`).
  function _stageLeaf(bytes32 _parentHash) internal returns (bytes32 leafCertHash) {
    bytes memory leaf = vm.readFileBinary("test/fixtures/test_attestation/leaf.der");
    registry.verifyTeeClientCert(leaf, _parentHash);
    leafCertHash = keccak256(leaf);
  }

  /// @dev Pre-stage the attestation: SHA-384 in one tx, ECDSA-P384 in the next. Only callable after
  ///      `_stageLeaf()`. Both staging txs must each fit under the osaka per-tx limit.
  function _stageAttestation(bytes32 _leafCertHash) internal {
    (bytes memory tbs, bytes memory signature) = _readAttestation();
    bytes32 tbsKeccak = registry.verifyTeeAttestationHash(tbs);
    registry.verifyTeeAttestationSig(tbsKeccak, signature, _leafCertHash);
  }

  function _cabundlePath(uint256 _i) internal view returns (string memory) {
    string memory padded = _i < 10 ? string.concat("0", vm.toString(_i)) : vm.toString(_i);
    return string.concat("test/fixtures/test_attestation/cabundle/", padded, ".der");
  }

  function _readAttestation() internal view returns (bytes memory tbs, bytes memory signature) {
    bytes memory attestation = vm.readFileBinary("test/fixtures/test_attestation/attestation.cose");
    return nitroValidator.decodeAttestationTbs(attestation);
  }

  function _readRootArgs(string memory _json) internal view returns (TestCertManager.RootCaConstants memory r) {
    r.certHash = _json.readBytes32(".certHash");
    r.notAfter = uint64(vm.parseUint(_json.readString(".notAfter")));
    int256 mpl = vm.parseInt(_json.readString(".maxPathLen"));
    r.maxPathLen = int64(mpl);
    r.subjectHash = _json.readBytes32(".subjectHash");
    r.pubKey = _json.readBytes(".pubKey");
  }

  /// @dev The most recent inbox message must target the mirror on this rollup version, with the constant
  ///      secret and the given content.
  function _assertLastMessage(bytes32 _contentHash) internal view {
    (bytes32 actor, uint256 version, bytes32 contentHash, bytes32 secretHash) = inbox.calls(inbox.callCount() - 1);
    assertEq(actor, L2_MIRROR);
    assertEq(version, ROLLUP_VERSION);
    assertEq(contentHash, _contentHash);
    assertEq(secretHash, OxideConstants.PORTAL_CONSTANT_SECRET_HASH);
  }
}
