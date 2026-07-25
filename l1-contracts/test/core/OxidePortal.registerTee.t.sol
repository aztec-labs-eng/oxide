// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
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

/**
 * @notice End-to-end coverage of `approveTeePcr0`, `verifyTeeCACert`, and `registerTee` driven
 *         by the *real* `NitroValidator` + a self-issued cert chain produced by
 *         `gen_test_attestation.ts`. Failure modes are exercised by varying the inputs the
 *         caller passes to `registerTee` (wrong pubkey, wrong eth address, stale clock, etc.) so
 *         the same fixture can stand in for every negative case — no mocking required.
 * @dev Tests load the committed `test/fixtures/test_attestation` fixture (see its README for how to
 *      regenerate it), deploy TestCertManager with the recorded root args, and warp into the cert
 *      validity window. Portal wiring is arbitrary — the fixture's PCR0 is not deployment-specific.
 */
contract OxidePortalRegisterTEETest is Test {
  using stdJson for string;

  bytes32 internal constant L2_PORTAL = bytes32(uint256(0xb12d));
  uint256 internal constant ROLLUP_VERSION = 7;

  address internal constant OWNER = address(0x0FFE);
  address internal constant USER = address(0xA11CE);
  uint256 internal constant RATE = 1 ether;
  uint256 internal constant GLOBAL_LIMIT = 500_000 ether;

  // Mirror of `TEERegistrationLib`'s events so vm.expectEmit can match by topic.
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

  // Loaded from summary.json in setUp.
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

    // Warp inside the cert validity window — the gen script issues certs valid `now ± a few
    // years` from script-run time, so the attestation timestamp itself is a safe choice.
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
      address(new Pool(IRollup(address(rollup)), OWNER)),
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

  // ──────────────────────────────────────────────────────────────────────────
  // approveTeePcr0 / verifyTeeCACert
  // ──────────────────────────────────────────────────────────────────────────

  function test_GivenCertIsSubmitted_WhenVerifyTeeCACertIsCalled() external {
    // The fixture's `cabundle/00.der` is signed by the test root. TestCertManager has the root
    // pre-saved by its constructor, so verifying the first cabundle entry against the root must
    // succeed and emit `TEECACertVerified`.
    bytes memory cert = vm.readFileBinary("test/fixtures/test_attestation/cabundle/00.der");

    vm.expectEmit(true, true, false, false, address(portal));
    emit TEECACertVerified(keccak256(cert), rootCertHash);

    bytes32 certHash = portal.verifyTeeCACert(cert, rootCertHash);
    assertEq(certHash, keccak256(cert));
  }

  function test_GivenAllCabundleStaged_WhenVerifyTeeClientCertIsCalled() external {
    // Stage every cabundle intermediate first; the leaf is signed by the last one, so
    // `verifyTeeClientCert` against its hash must succeed and emit `TEEClientCertVerified`.
    bytes32 parentHash = _stageCabundle();
    bytes memory leaf = vm.readFileBinary("test/fixtures/test_attestation/leaf.der");

    vm.expectEmit(true, true, false, false, address(portal));
    emit TEEClientCertVerified(keccak256(leaf), parentHash);

    bytes32 certHash = portal.verifyTeeClientCert(leaf, parentHash);
    assertEq(certHash, keccak256(leaf));
  }

  function test_GivenParentUnstaged_WhenVerifyTeeClientCertIsCalled() external {
    // The leaf's parent is the last cabundle entry, so without staging the intermediates it is
    // not in the cert manager. `CertManager._verifyCert` reverts with `parent cert unverified`.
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
    // A Nitro enclave booted in debug mode emits 48 zero bytes as every PCR; approving
    // `keccak256(48 zero bytes)` would trust any debug-mode enclave on any image.
    bytes32 debugPcr0Hash = keccak256(new bytes(48));
    vm.expectRevert(Errors.TEERegistration__DebugModeTEEPcr0Hash.selector);
    vm.prank(OWNER);
    portal.approveTeePcr0(debugPcr0Hash);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // verifyTeeAttestationHash / verifyTeeAttestationSig
  // ──────────────────────────────────────────────────────────────────────────

  function test_GivenLegitimateStaging_WhenVerifyTeeAttestationSig_BindsToLeafCertHash() external {
    // Positive control: a legitimate two-stage pre-verify records the leaf cert hash in
    // `verifiedAttestationLeaf` — `validateAttestation` later uses this to confirm the staged
    // leaf matches the leaf cert embedded in the TBS.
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
    // A signature that doesn't verify against the staged leaf's pubkey must revert at the
    // staging step — otherwise an attacker could mark an arbitrary TBS as "verified" with any
    // leaf hash they choose.
    bytes32 leafParentHash = _stageCabundle();
    bytes32 leafCertHash = _stageLeaf(leafParentHash);

    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 tbsKeccak = portal.verifyTeeAttestationHash(tbs);

    // Flip a bit in the signature so it no longer verifies.
    bytes memory bogusSig = abi.encodePacked(signature);
    bogusSig[0] = bytes1(uint8(bogusSig[0]) ^ 0x01);

    vm.expectRevert("invalid sig");
    portal.verifyTeeAttestationSig(tbsKeccak, bogusSig, leafCertHash);
  }

  function test_GivenCALeafHash_WhenVerifyTeeAttestationSig_Reverts() external {
    // Nitro COSE-Sign1 is always signed by an enclave leaf (client cert). Even if a holder of an
    // AWS-chained CA cert's key could produce a valid signature, staging with a CA hash must
    // revert — defense in depth for the leaf-binding check in `validateAttestation`.
    _stageCabundle();
    bytes memory caCert = vm.readFileBinary(_cabundlePath(cabundleCount - 1)); // CA, not leaf
    bytes32 caCertHash = keccak256(caCert);

    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 tbsKeccak = portal.verifyTeeAttestationHash(tbs);

    vm.expectRevert("expected client cert, not CA");
    portal.verifyTeeAttestationSig(tbsKeccak, signature, caCertHash);
  }

  function test_GivenTbsHashNotStaged_WhenVerifyTeeAttestationSig_Reverts() external {
    // The two staging steps must run in order; `verifyTeeAttestationSig` reverts if the SHA-384
    // hash for the TBS hasn't been cached yet.
    bytes32 leafParentHash = _stageCabundle();
    bytes32 leafCertHash = _stageLeaf(leafParentHash);

    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 tbsKeccak = keccak256(tbs); // hash NOT staged

    vm.expectRevert("tbs hash not staged");
    portal.verifyTeeAttestationSig(tbsKeccak, signature, leafCertHash);
  }

  function test_GivenCorruptedLeafBinding_WhenRegisterTee_FallsBackToInlineCheck() external {
    // An attacker who gets the staged map pointing at a leaf hash that differs from the leaf embedded in
    // the TBS (e.g. by signing the TBS with a different, still AWS-chained, leaf key) gains nothing:
    // `validateAttestation` compares the two and on mismatch falls back to the inline
    // `_verifySignature(parent.pubKey, sha384(tbs), sig)` against the embedded leaf's pubkey.
    _initialize();
    _approvePcr0();
    bytes32 leafParentHash = _stageCabundle();
    bytes32 leafCertHash = _stageLeaf(leafParentHash);
    _stageAttestation(leafCertHash);

    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 tbsKeccak = keccak256(tbs);

    // Sanity: legitimate staging recorded the real leaf cert hash.
    assertEq(OxideNitroValidator(address(nitroValidator)).verifiedAttestationLeaf(tbsKeccak), leafCertHash);

    // Corrupt the binding directly. `verifiedAttestationLeaf` is at storage slot 1
    // (slot 0 is `attestationSha384`).
    bytes32 wrongLeafHash = keccak256("not-the-embedded-leaf");
    bytes32 slot = keccak256(abi.encode(tbsKeccak, uint256(1)));
    vm.store(address(nitroValidator), slot, wrongLeafHash);
    assertEq(OxideNitroValidator(address(nitroValidator)).verifiedAttestationLeaf(tbsKeccak), wrongLeafHash);

    // The mismatch sends registerTee down the inline verify, which rejects the forged signature.
    bytes memory bogusSig = abi.encodePacked(signature);
    bogusSig[0] = bytes1(uint8(bogusSig[0]) ^ 0x01);

    vm.expectRevert("invalid sig");
    portal.registerTee(tbs, bogusSig, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // registerTee
  // ──────────────────────────────────────────────────────────────────────────

  function test_GivenValidNitroAttestation_WhenRegisterTeeIsCalled() external {
    // Happy path: registration is permissionless, so we drive the call from a non-owner USER and
    // assert the binding is recorded plus the L2 mirror message is enqueued via `TEEAdded`.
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
    // Half-staged flow: cabundle + leaf cert staged, attestation signature not. `registerTee` then still
    // does SHA-384(TBS) + the COSE-Sign1 ECDSA inline (~18M), over the ~16.78M EIP-7883 per-tx limit —
    // `test_GivenAllStagedIncludingAttestationSig_*` is the production path. This one pins the leaf-staging
    // saving over the ~30M unstaged baseline.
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
    // `forge coverage` inflates gas ~3-4× via instrumentation, so CI sets FORGE_COVERAGE=1 and the guard
    // skips there.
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
    // Fully-staged path: every cabundle cert, the leaf, AND the COSE attestation signature. The only
    // path that keeps every tx below the ~16.78M EIP-7883 per-tx gas limit.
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
    // Fully staged, registerTee only does CBOR parsing + PCR0/user_data checks + storage write + L2
    // mirror message, well under the per-tx limit; the ceiling leaves head-room for fixture drift.
    if (!vm.envOr("FORGE_COVERAGE", false)) {
      assertLt(gasUsed, 10_000_000, "registerTee gas regressed past 10M with full staging");
    }

    assertTrue(portal.isTeeActive(teeEthAddress));
  }

  function test_GivenCabundleIsNotStaged_WhenRegisterTeeIsCalled() external {
    // Without pre-staging via `verifyTeeCACert`, `registerTee` must still succeed by walking the
    // cabundle inline — `NitroValidator.verifyCertBundle` calls `CertManager.verifyCACert` for
    // each entry and `verifyClientCert` for the leaf in the same transaction. The single-tx path
    // is more gas-heavy but functionally equivalent; staging is purely a gas-amortization
    // optimisation, not a precondition.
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
    // `Uninitialized()` fires before any attestation parsing, so we don't need to stage the
    // cabundle or approve PCR0 here.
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

    // Warp past `timestampMillis + TEE_ATTESTATION_MAX_AGE` so the attestation is older than the
    // portal allows. The cert chain stays inside its own validity window because the gen script
    // issues certs valid for ~10 years — so we land specifically on `StaleTEEAttestation`.
    vm.warp(timestampMillis / 1000 + portal.TEE_ATTESTATION_MAX_AGE() + 1);

    (bytes memory tbs, bytes memory signature) = _attestation();
    vm.expectRevert(Errors.TEERegistration__StaleTEEAttestation.selector);
    portal.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenTamperedPubKey_WhenRegisterTeeIsCalled() external {
    // Flipping a bit of an on-curve X almost always produces a coordinate that is not on the
    // secp256k1 curve, so registration rejects it at the on-curve gate before reaching user_data
    // validation. Either failure mode rejects the registration; the on-curve check is the earlier
    // line of defence and is what this test pins.
    _initialize();
    _approvePcr0();
    _stageCabundle();

    (bytes memory tbs, bytes memory signature) = _attestation();
    bytes32 wrongPubKeyX = bytes32(uint256(teePubKeyX) ^ 1);

    vm.expectRevert(Errors.TEERegistration__OffCurveTEEPubKey.selector);
    portal.registerTee(tbs, signature, wrongPubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenWrongOnCurvePubKey_WhenRegisterTeeIsCalled() external {
    // Distinct from `test_GivenTamperedPubKey...`: pass a pubkey that IS on-curve but is NOT the
    // one the attestation committed to. Registration must then fall through to the user_data
    // check and revert with `InvalidTEERegistrationUserData`. We use the secp256k1 generator
    // `(Gx, Gy)` as a known on-curve point distinct from the fixture's pubkey.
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

  // ──────────────────────────────────────────────────────────────────────────
  // helpers
  // ──────────────────────────────────────────────────────────────────────────

  function _initialize() internal {
    vm.prank(OWNER);
    portal.initialize(L2_PORTAL);
  }

  function _approvePcr0() internal {
    vm.prank(OWNER);
    portal.approveTeePcr0(keccak256(pcr0));
  }

  /// @dev Pre-cache each cabundle entry via `verifyTeeCACert` so the eventual `registerTee` call
  ///      doesn't redo the (expensive) ASN.1 + ECDSA384 walk. Optional — `registerTee` would
  ///      verify them inline anyway — but staging cuts test runtime by ~20×. Returns the hash of
  ///      the last cabundle entry, which is what callers pass to `verifyTeeClientCert` for the
  ///      leaf (the leaf is signed by the last cabundle entry).
  function _stageCabundle() internal returns (bytes32 parentHash) {
    parentHash = rootCertHash;
    for (uint256 i = 0; i < cabundleCount; i++) {
      parentHash = portal.verifyTeeCACert(vm.readFileBinary(_cabundlePath(i)), parentHash);
    }
  }

  /// @dev Stage the leaf cert too — only callable after `_stageCabundle()`. Pass the parent hash
  ///      returned by `_stageCabundle()` (i.e. `keccak256(lastIntermediate)`).
  function _stageLeaf(bytes32 _parentHash) internal returns (bytes32 leafCertHash) {
    bytes memory leaf = vm.readFileBinary("test/fixtures/test_attestation/leaf.der");
    portal.verifyTeeClientCert(leaf, _parentHash);
    leafCertHash = keccak256(leaf);
  }

  /// @dev Pre-stage the attestation: SHA-384 in one tx, ECDSA-P384 in the next. Only callable
  ///      after `_stageLeaf()`. Both staging txs must each fit under the osaka per-tx limit.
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
