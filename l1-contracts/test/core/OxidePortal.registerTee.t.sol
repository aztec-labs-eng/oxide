// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {deployTestNameRegistry} from "@test/helpers/TestNameRegistry.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {INitroValidator, TEERegistrationLib} from "@core/lib/TEERegistrationLib.sol";
import {TestCertManager} from "@test/fixtures/TestCertManager.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IHaveVersion, IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Test, stdJson} from "forge-std/Test.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {MockProofVerifier} from "@test/fixtures/MockProofVerifier.sol";
import {MockInbox} from "@test/fixtures/MockInbox.sol";
import {MockOutbox} from "@test/fixtures/MockOutbox.sol";
import {MockRegistry} from "@test/fixtures/MockRegistry.sol";
import {MockRollup} from "@test/fixtures/MockRollup.sol";
import {NitroValidator as OxideNitroValidator} from "@core/lib/NitroValidator.sol";
import {Errors} from "@core/lib/Errors.sol";

interface ITestNitroValidator is INitroValidator {
  function decodeAttestationTbs(bytes memory attestation)
    external
    pure
    returns (bytes memory attestationTbs, bytes memory signature);
}

contract OxidePortalRegisterTEETest is Test {
  using stdJson for string;

  bytes32 internal constant L2_PORTAL = bytes32(uint256(0xb12d));
  uint256 internal constant ROLLUP_VERSION = 7;

  address internal constant OWNER = address(0x0FFE);
  address internal constant USER = address(0xA11CE);
  uint256 internal constant RATE = 1 ether;
  uint256 internal constant GLOBAL_LIMIT = 500_000 ether;

  event TEEAdded(
    address indexed tee,
    bytes32 pubKeyX,
    bytes32 pubKeyY,
    bytes32 encPubKeyX,
    bytes32 encPubKeyY,
    bytes32 messageKey,
    uint256 index
  );
  event TEEPcr0Approved(bytes32 indexed pcr0Hash);
  event TEECACertVerified(bytes32 indexed certHash, bytes32 indexed parentCertHash);
  event TEEClientCertVerified(bytes32 indexed certHash, bytes32 indexed parentCertHash);

  OxidePortal internal portal;
  TestERC20 internal underlying;
  MockInbox internal inbox;
  MockOutbox internal outbox;
  MockRollup internal rollup;
  MockRegistry internal registry;
  MockProofVerifier internal frozenNotesRefundVerifier;
  MockProofVerifier internal frozenDepositRefundVerifier;
  MockProofVerifier internal unprocessedDepositRefundVerifier;
  ICertManager internal testCertManager;
  ITestNitroValidator internal nitroValidator;

  bytes32 internal teePubKeyX;
  bytes32 internal teePubKeyY;
  address internal teeEthAddress;
  bytes32 internal encPubKeyX;
  bytes32 internal encPubKeyY;
  bytes internal pcr0;
  uint256 internal timestampMillis;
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
    timestampMillis = vm.parseUint(summary.readString(".timestampMillis"));
    cabundleCount = summary.readUint(".cabundleCount");
    rootCertHash = summary.readBytes32(".rootCertHash");

    vm.warp(timestampMillis / 1000);

    string memory rootArgs = vm.readFile("test/fixtures/test_attestation/root_args.json");
    testCertManager = ICertManager(address(new TestCertManager(_readRootArgs(rootArgs))));
    nitroValidator = ITestNitroValidator(address(new OxideNitroValidator(testCertManager)));

    underlying = new TestERC20("Test", "TST", address(this));
    inbox = new MockInbox();
    outbox = new MockOutbox();
    rollup = new MockRollup();
    rollup.setInbox(IInbox(address(inbox)));
    rollup.setOutbox(IOutbox(address(outbox)));
    registry = new MockRegistry();
    registry.setRollup(ROLLUP_VERSION, IHaveVersion(address(rollup)));
    frozenNotesRefundVerifier = new MockProofVerifier();
    frozenDepositRefundVerifier = new MockProofVerifier();
    unprocessedDepositRefundVerifier = new MockProofVerifier();

    portal = new OxidePortal(
      OWNER,
      address(new Pool(IRollup(address(rollup)), OWNER, address(deployTestNameRegistry(OWNER)))),
      OxidePortal.FpcFunding({funder: address(0xF9C), cut: 0}),
      testCertManager,
      INitroValidator(address(nitroValidator)),
      IERC20(address(underlying)),
      IRegistry(address(registry)),
      ROLLUP_VERSION,
      OxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(frozenNotesRefundVerifier)),
        frozenDeposit: IVerifier(address(frozenDepositRefundVerifier)),
        unprocessedDeposit: IVerifier(address(unprocessedDepositRefundVerifier))
      }),
      RATE,
      GLOBAL_LIMIT
    );
  }

  function test_GivenCertIsSubmitted_WhenVerifyTeeCACertIsCalled() external {
    bytes memory cert = vm.readFileBinary("test/fixtures/test_attestation/cabundle/00.der");

    vm.expectEmit(true, true, false, false, address(portal));
    emit TEECACertVerified(keccak256(cert), rootCertHash);

    bytes32 certHash = portal.verifyTeeCACert(cert, rootCertHash);
    assertEq(certHash, keccak256(cert));
  }

  function test_GivenAllCabundleStaged_WhenVerifyTeeClientCertIsCalled() external {
    bytes32 parentHash = _stageCabundle();
    bytes memory leaf = vm.readFileBinary("test/fixtures/test_attestation/leaf.der");

    vm.expectEmit(true, true, false, false, address(portal));
    emit TEEClientCertVerified(keccak256(leaf), parentHash);

    bytes32 certHash = portal.verifyTeeClientCert(leaf, parentHash);
    assertEq(certHash, keccak256(leaf));
  }

  function test_GivenParentUnstaged_WhenVerifyTeeClientCertIsCalled() external {
    bytes memory leaf = vm.readFileBinary("test/fixtures/test_attestation/leaf.der");
    bytes memory lastIntermediate = vm.readFileBinary(_cabundlePath(cabundleCount - 1));

    vm.expectRevert("parent cert unverified");
    portal.verifyTeeClientCert(leaf, keccak256(lastIntermediate));
  }

  function test_GivenOwnerApprovesPcr0() external {
    bytes32 pcr0Hash = bytes32(uint256(0xCAFE));

    vm.expectEmit(true, false, false, false, address(portal));
    emit TEEPcr0Approved(pcr0Hash);

    vm.prank(OWNER);
    portal.approveTeePcr0(pcr0Hash);

    assertTrue(portal.$approvedTeePcr0(pcr0Hash));
  }

  function test_GivenZeroPcr0Hash_WhenApproveTeePcr0IsCalled() external {
    vm.expectRevert(Errors.TEERegistration__ZeroTEEPcr0Hash.selector);
    vm.prank(OWNER);
    portal.approveTeePcr0(bytes32(0));
  }

  function test_GivenDebugModePcr0Hash_WhenApproveTeePcr0IsCalled() external {
    bytes32 debugPcr0Hash = keccak256(new bytes(48));
    vm.expectRevert(Errors.TEERegistration__DebugModeTEEPcr0Hash.selector);
    vm.prank(OWNER);
    portal.approveTeePcr0(debugPcr0Hash);
  }

  function test_GivenLegitimateStaging_WhenVerifyTeeAttestationSig_BindsToLeafCertHash() external {
    bytes32 leafParentHash = _stageCabundle();
    bytes32 leafCertHash = _stageLeaf(leafParentHash);

    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 tbsKeccak = portal.verifyTeeAttestationHash(tbs);
    portal.verifyTeeAttestationSig(tbsKeccak, signature, leafCertHash);

    assertEq(
      OxideNitroValidator(address(nitroValidator)).verifiedAttestationLeaf(tbsKeccak),
      leafCertHash,
      "staging must bind tbs hash -> leaf cert hash"
    );
  }

  function test_GivenWrongSignature_WhenVerifyTeeAttestationSig_Reverts() external {
    bytes32 leafParentHash = _stageCabundle();
    bytes32 leafCertHash = _stageLeaf(leafParentHash);

    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 tbsKeccak = portal.verifyTeeAttestationHash(tbs);

    bytes memory bogusSig = abi.encodePacked(signature);
    bogusSig[0] = bytes1(uint8(bogusSig[0]) ^ 0x01);

    vm.expectRevert("invalid sig");
    portal.verifyTeeAttestationSig(tbsKeccak, bogusSig, leafCertHash);
  }

  function test_GivenCALeafHash_WhenVerifyTeeAttestationSig_Reverts() external {
    _stageCabundle();
    bytes memory caCert = vm.readFileBinary(_cabundlePath(cabundleCount - 1));
    bytes32 caCertHash = keccak256(caCert);

    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 tbsKeccak = portal.verifyTeeAttestationHash(tbs);

    vm.expectRevert("expected client cert, not CA");
    portal.verifyTeeAttestationSig(tbsKeccak, signature, caCertHash);
  }

  function test_GivenTbsHashNotStaged_WhenVerifyTeeAttestationSig_Reverts() external {
    bytes32 leafParentHash = _stageCabundle();
    bytes32 leafCertHash = _stageLeaf(leafParentHash);

    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 tbsKeccak = keccak256(tbs);

    vm.expectRevert("tbs hash not staged");
    portal.verifyTeeAttestationSig(tbsKeccak, signature, leafCertHash);
  }

  function test_GivenCorruptedLeafBinding_WhenRegisterTee_FallsBackToInlineCheck() external {
    _initialize();
    _approvePcr0();
    bytes32 leafParentHash = _stageCabundle();
    bytes32 leafCertHash = _stageLeaf(leafParentHash);
    _stageAttestation(leafCertHash);

    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 tbsKeccak = keccak256(tbs);

    assertEq(OxideNitroValidator(address(nitroValidator)).verifiedAttestationLeaf(tbsKeccak), leafCertHash);

    bytes32 wrongLeafHash = keccak256("not-the-embedded-leaf");
    bytes32 slot = keccak256(abi.encode(tbsKeccak, uint256(1)));
    vm.store(address(nitroValidator), slot, wrongLeafHash);
    assertEq(OxideNitroValidator(address(nitroValidator)).verifiedAttestationLeaf(tbsKeccak), wrongLeafHash);

    bytes memory bogusSig = abi.encodePacked(signature);
    bogusSig[0] = bytes1(uint8(bogusSig[0]) ^ 0x01);

    vm.expectRevert("invalid sig");
    portal.registerTee(tbs, bogusSig, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenValidNitroAttestation_WhenRegisterTeeIsCalled() external {
    _initialize();
    _approvePcr0();
    _stageCabundle();

    (bytes memory tbs, bytes memory signature) = _attestation();

    vm.expectEmit(true, false, false, false, address(portal));
    emit TEEAdded(teeEthAddress, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY, bytes32(0), 0);

    vm.prank(USER);
    portal.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);

    assertTrue(portal.isTeeActive(teeEthAddress));
    assertFalse(portal.isTeeActive(address(0xB12)));
    (bytes32 pcr0Hash, TEERegistrationLib.TEEKeys memory keys) = portal.$teeBindings(teeEthAddress);
    assertEq(pcr0Hash, keccak256(pcr0));
    assertEq(keys.pubKeyX, teePubKeyX);
    assertEq(keys.pubKeyY, teePubKeyY);
    assertEq(keys.encPubKeyX, encPubKeyX);
    assertEq(keys.encPubKeyY, encPubKeyY);
  }

  function test_GivenCabundleAndLeafStaged_WhenRegisterTeeIsCalled() external {
    _initialize();
    _approvePcr0();
    bytes32 leafParentHash = _stageCabundle();
    _stageLeaf(leafParentHash);

    (bytes memory tbs, bytes memory signature) = _attestation();

    vm.expectEmit(true, false, false, false, address(portal));
    emit TEEAdded(teeEthAddress, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY, bytes32(0), 0);

    vm.prank(USER);
    uint256 gasBefore = gasleft();
    portal.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
    uint256 gasUsed = gasBefore - gasleft();
    if (!vm.envOr("FORGE_COVERAGE", false)) {
      assertLt(gasUsed, 20_000_000, "registerTee gas regressed past 20M with leaf staging");
    }

    assertTrue(portal.isTeeActive(teeEthAddress));
    (bytes32 pcr0Hash, TEERegistrationLib.TEEKeys memory keys) = portal.$teeBindings(teeEthAddress);
    assertEq(pcr0Hash, keccak256(pcr0));
    assertEq(keys.pubKeyX, teePubKeyX);
    assertEq(keys.pubKeyY, teePubKeyY);
    assertEq(keys.encPubKeyX, encPubKeyX);
    assertEq(keys.encPubKeyY, encPubKeyY);
  }

  function test_GivenAllStagedIncludingAttestationSig_WhenRegisterTeeIsCalled() external {
    _initialize();
    _approvePcr0();
    bytes32 leafParentHash = _stageCabundle();
    bytes32 leafCertHash = _stageLeaf(leafParentHash);
    _stageAttestation(leafCertHash);

    (bytes memory tbs, bytes memory signature) = _attestation();

    vm.expectEmit(true, false, false, false, address(portal));
    emit TEEAdded(teeEthAddress, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY, bytes32(0), 0);

    vm.prank(USER);
    uint256 gasBefore = gasleft();
    portal.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
    uint256 gasUsed = gasBefore - gasleft();
    if (!vm.envOr("FORGE_COVERAGE", false)) {
      assertLt(gasUsed, 10_000_000, "registerTee gas regressed past 10M with full staging");
    }

    assertTrue(portal.isTeeActive(teeEthAddress));
  }

  function test_GivenCabundleIsNotStaged_WhenRegisterTeeIsCalled() external {
    _initialize();
    _approvePcr0();

    (bytes memory tbs, bytes memory signature) = _attestation();
    portal.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);

    assertTrue(portal.isTeeActive(teeEthAddress));
    (bytes32 pcr0Hash, TEERegistrationLib.TEEKeys memory keys) = portal.$teeBindings(teeEthAddress);
    assertEq(pcr0Hash, keccak256(pcr0));
    assertEq(keys.pubKeyX, teePubKeyX);
    assertEq(keys.pubKeyY, teePubKeyY);
    assertEq(keys.encPubKeyX, encPubKeyX);
    assertEq(keys.encPubKeyY, encPubKeyY);
  }

  function test_GivenPortalIsUninitialized_WhenRegisterTeeIsCalled() external {
    (bytes memory tbs, bytes memory signature) = _attestation();
    vm.expectRevert(Errors.OxidePortal__Uninitialized.selector);
    portal.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenPcr0IsNotApproved_WhenRegisterTeeIsCalled() external {
    _initialize();
    _stageCabundle();

    (bytes memory tbs, bytes memory signature) = _attestation();
    vm.expectRevert(abi.encodeWithSelector(Errors.TEERegistration__UnapprovedTEEPcr0.selector, keccak256(pcr0)));
    portal.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenAttestationIsStale_WhenRegisterTeeIsCalled() external {
    _initialize();
    _approvePcr0();
    _stageCabundle();

    vm.warp(timestampMillis / 1000 + portal.TEE_ATTESTATION_MAX_AGE() + 1);

    (bytes memory tbs, bytes memory signature) = _attestation();
    vm.expectRevert(Errors.TEERegistration__StaleTEEAttestation.selector);
    portal.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenTamperedPubKey_WhenRegisterTeeIsCalled() external {
    _initialize();
    _approvePcr0();
    _stageCabundle();

    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 wrongPubKeyX = bytes32(uint256(teePubKeyX) ^ 1);

    vm.expectRevert(Errors.TEERegistration__OffCurveTEEPubKey.selector);
    portal.registerTee(tbs, signature, wrongPubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenWrongOnCurvePubKey_WhenRegisterTeeIsCalled() external {
    _initialize();
    _approvePcr0();
    _stageCabundle();

    bytes32 generatorX = bytes32(0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798);
    bytes32 generatorY = bytes32(0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8);

    (bytes memory tbs, bytes memory signature) = _attestation();

    vm.expectRevert(Errors.TEERegistration__InvalidTEERegistrationUserData.selector);
    portal.registerTee(tbs, signature, generatorX, generatorY, encPubKeyX, encPubKeyY);
  }

  function test_GivenTeeIsAlreadyRegistered_WhenRegisterTeeIsCalled() external {
    _initialize();
    _approvePcr0();
    _stageCabundle();

    (bytes memory tbs, bytes memory signature) = _attestation();
    portal.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);

    vm.expectRevert(Errors.TEERegistration__AlreadyRegistered.selector);
    portal.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function _initialize() internal {
    vm.prank(OWNER);
    portal.initialize(L2_PORTAL);
  }

  function _approvePcr0() internal {
    vm.prank(OWNER);
    portal.approveTeePcr0(keccak256(pcr0));
  }

  function _stageCabundle() internal returns (bytes32 parentHash) {
    parentHash = rootCertHash;
    for (uint256 i = 0; i < cabundleCount; i++) {
      parentHash = portal.verifyTeeCACert(vm.readFileBinary(_cabundlePath(i)), parentHash);
    }
  }

  function _stageLeaf(bytes32 _parentHash) internal returns (bytes32 leafCertHash) {
    bytes memory leaf = vm.readFileBinary("test/fixtures/test_attestation/leaf.der");
    portal.verifyTeeClientCert(leaf, _parentHash);
    leafCertHash = keccak256(leaf);
  }

  function _stageAttestation(bytes32 _leafCertHash) internal {
    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 tbsKeccak = portal.verifyTeeAttestationHash(tbs);
    portal.verifyTeeAttestationSig(tbsKeccak, signature, _leafCertHash);
  }

  function _cabundlePath(uint256 _i) internal view returns (string memory) {
    string memory padded = _i < 10 ? string.concat("0", vm.toString(_i)) : vm.toString(_i);
    return string.concat("test/fixtures/test_attestation/cabundle/", padded, ".der");
  }

  function _attestation() internal view returns (bytes memory tbs, bytes memory signature) {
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
}
