// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TeeRegistry} from "@core/TeeRegistry.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {INitroValidator, TEERegistrationLib} from "@core/lib/TEERegistrationLib.sol";
import {TestCertManager} from "@test/fixtures/TestCertManager.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IHaveVersion, IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Test, stdJson} from "forge-std/Test.sol";
import {MockInbox} from "@test/fixtures/MockInbox.sol";
import {MockRegistry} from "@test/fixtures/MockRegistry.sol";
import {MockRollup} from "@test/fixtures/MockRollup.sol";
import {Array} from "@test/helpers/Array.sol";
import {NitroValidator as OxideNitroValidator} from "@core/lib/NitroValidator.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@core/lib/Errors.sol";

interface ITestNitroValidator is INitroValidator {
  function decodeAttestationTbs(bytes memory attestation)
    external
    pure
    returns (bytes memory attestationTbs, bytes memory signature);

  function verifiedAttestationLeaf(bytes32 attestationTbsKeccak) external view returns (bytes32 leafCertHash);
}

contract TeeRegistryTest is Test {
  using stdJson for string;

  string internal constant LEAF_CERT_PATH = "test/fixtures/test_attestation/leaf.der";
  bytes32 internal constant L2_MIRROR = bytes32(uint256(0x4a12));
  uint256 internal constant ROLLUP_VERSION = 7;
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
  // constructor allow-list
  // ──────────────────────────────────────────────────────────────────────────

  function test_GivenPcr0List_WhenDeployed_ThenEveryEntryIsApproved() external {
    bytes32 otherPcr0Hash = keccak256("another-measurement");
    bytes32[] memory pcr0Hashes = Array.from(pcr0Hash, otherPcr0Hash);

    vm.expectEmit(true, false, false, false);
    emit TEERegistrationLib.TEEPcr0Approved(pcr0Hash);
    vm.expectEmit(true, false, false, false);
    emit TEERegistrationLib.TEEPcr0Approved(otherPcr0Hash);

    TeeRegistry listRegistry = _newRegistry(pcr0Hashes, testCertManager, nitroValidator, L2_MIRROR);

    assertTrue(listRegistry.$approvedTeePcr0(pcr0Hash));
    assertTrue(listRegistry.$approvedTeePcr0(otherPcr0Hash));
    assertFalse(listRegistry.$approvedTeePcr0(keccak256("never-listed")));
  }

  function test_GivenEmptyPcr0List_WhenDeployed_ThenReverts() external {
    vm.expectRevert(Errors.TeeRegistry__EmptyPcr0List.selector);
    _newRegistry(new bytes32[](0), testCertManager, nitroValidator, L2_MIRROR);
  }

  function test_GivenZeroPcr0HashInList_WhenDeployed_ThenReverts() external {
    vm.expectRevert(Errors.TEERegistration__ZeroTEEPcr0Hash.selector);
    _newRegistry(Array.from(bytes32(0)), testCertManager, nitroValidator, L2_MIRROR);
  }

  function test_GivenDebugModePcr0HashInList_WhenDeployed_ThenReverts() external {
    vm.expectRevert(Errors.TEERegistration__DebugModeTEEPcr0Hash.selector);
    _newRegistry(Array.from(keccak256(new bytes(48))), testCertManager, nitroValidator, L2_MIRROR);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // verifyTeeCACert / verifyTeeClientCert
  // ──────────────────────────────────────────────────────────────────────────

  function test_GivenCertSignedByTheRoot_WhenVerifyTeeCACertIsCalled_ThenCertIsVerified() external {
    // The fixture's `cabundle/00.der` is signed by the test root. TestCertManager has the root pre-saved by its
    // constructor, so verifying the first cabundle entry against the root must succeed and emit
    // `TEECACertVerified`.
    bytes memory cert = vm.readFileBinary(_cabundlePath(0));

    vm.expectEmit(true, true, false, false, address(registry));
    emit TEERegistrationLib.TEECACertVerified(keccak256(cert), rootCertHash);

    assertEq(registry.verifyTeeCACert(cert, rootCertHash), keccak256(cert));
  }

  function test_GivenAllCabundleStaged_WhenVerifyTeeClientCertIsCalled_ThenCertIsVerified() external {
    // Stage every cabundle intermediate first; the leaf is signed by the last one, so `verifyTeeClientCert`
    // against its hash must succeed and emit `TEEClientCertVerified`.
    bytes32 parentHash = _stageCabundle();
    bytes memory leaf = vm.readFileBinary(LEAF_CERT_PATH);

    vm.expectEmit(true, true, false, false, address(registry));
    emit TEERegistrationLib.TEEClientCertVerified(keccak256(leaf), parentHash);

    assertEq(registry.verifyTeeClientCert(leaf, parentHash), keccak256(leaf));
  }

  function test_GivenParentIsNotStaged_WhenVerifyTeeClientCertIsCalled_ThenReverts() external {
    // The leaf's parent is the last cabundle entry, so without staging the intermediates it is not in the cert
    // manager. `CertManager._verifyCert` reverts with `parent cert unverified`.
    bytes memory leaf = vm.readFileBinary(LEAF_CERT_PATH);
    bytes memory lastIntermediate = vm.readFileBinary(_cabundlePath(cabundleCount - 1));

    vm.expectRevert("parent cert unverified");
    registry.verifyTeeClientCert(leaf, keccak256(lastIntermediate));
  }

  // ──────────────────────────────────────────────────────────────────────────
  // verifyTeeAttestationHash / verifyTeeAttestationSig
  //
  // Security properties under test:
  //   - staged signature must verify against the staged leaf cert's pubkey
  //   - staged leaf must be a client cert, not a CA (Nitro COSE-Sign1 invariant)
  //   - registration of the staged TBS hash binds to the leaf cert hash, not just a bool
  //   - `validateAttestation` requires staged-leaf hash == embedded-leaf hash before skipping the inline COSE
  //     verify (otherwise any AWS-chained leaf key holder could forge the bypass)
  // ──────────────────────────────────────────────────────────────────────────

  function test_GivenLegitimateStaging_WhenVerifyTeeAttestationSigIsCalled_ThenTbsHashBindsToTheLeafCert() external {
    // Positive control: a legitimate two-stage pre-verify records the leaf cert hash in `verifiedAttestationLeaf`
    // — `validateAttestation` later uses this to confirm the staged leaf matches the leaf cert embedded in the
    // TBS.
    bytes32 leafCertHash = _stageLeaf(_stageCabundle());
    (bytes memory tbs, bytes memory signature) = _readAttestation();

    bytes32 tbsKeccak = registry.verifyTeeAttestationHash(tbs);
    registry.verifyTeeAttestationSig(tbsKeccak, signature, leafCertHash);

    assertEq(
      nitroValidator.verifiedAttestationLeaf(tbsKeccak), leafCertHash, "staging must bind tbs hash -> leaf cert hash"
    );
  }

  function test_GivenWrongSignature_WhenVerifyTeeAttestationSigIsCalled_ThenReverts() external {
    // A signature that doesn't verify against the staged leaf's pubkey must revert at the staging step —
    // otherwise an attacker could mark an arbitrary TBS as "verified" with any leaf hash they choose.
    bytes32 leafCertHash = _stageLeaf(_stageCabundle());
    (bytes memory tbs, bytes memory signature) = _readAttestation();
    bytes32 tbsKeccak = registry.verifyTeeAttestationHash(tbs);

    vm.expectRevert("invalid sig");
    registry.verifyTeeAttestationSig(tbsKeccak, _flipFirstByte(signature), leafCertHash);
  }

  function test_GivenCACertHash_WhenVerifyTeeAttestationSigIsCalled_ThenReverts() external {
    // Nitro COSE-Sign1 is always signed by an enclave leaf (client cert). Even if a holder of an AWS-chained CA
    // cert's key could produce a valid signature, staging with a CA hash must revert — defense in depth for the
    // leaf-binding check in `validateAttestation`.
    _stageCabundle();
    bytes32 caCertHash = keccak256(vm.readFileBinary(_cabundlePath(cabundleCount - 1))); // CA, not leaf
    (bytes memory tbs, bytes memory signature) = _readAttestation();
    bytes32 tbsKeccak = registry.verifyTeeAttestationHash(tbs);

    vm.expectRevert("expected client cert, not CA");
    registry.verifyTeeAttestationSig(tbsKeccak, signature, caCertHash);
  }

  function test_GivenTbsHashIsNotStaged_WhenVerifyTeeAttestationSigIsCalled_ThenReverts() external {
    // The two staging steps must run in order; `verifyTeeAttestationSig` reverts if the SHA-384 hash for the TBS
    // hasn't been cached yet.
    bytes32 leafCertHash = _stageLeaf(_stageCabundle());
    (bytes memory tbs, bytes memory signature) = _readAttestation();
    bytes32 tbsKeccak = keccak256(tbs); // hash NOT staged

    vm.expectRevert("tbs hash not staged");
    registry.verifyTeeAttestationSig(tbsKeccak, signature, leafCertHash);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // registerTee / isRegisteredTee
  // ──────────────────────────────────────────────────────────────────────────

  function test_GivenApprovedPcr0_WhenRegisterTeeIsCalled_ThenTeeIsBoundAndMessageIsSent() external {
    assertFalse(registry.isRegisteredTee(teeEthAddress));

    _stageCabundle();
    (bytes memory tbs, bytes memory signature) = _readAttestation();
    inbox.primeNext(MSG_KEY, MSG_INDEX);

    vm.expectEmit(true, true, true, true, address(registry));
    emit TEERegistrationLib.TEEAdded(teeEthAddress, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY, MSG_KEY, MSG_INDEX);

    vm.prank(USER);
    (bytes32 key, uint256 index) = registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);

    assertEq(key, MSG_KEY);
    assertEq(index, MSG_INDEX);
    assertTrue(registry.isRegisteredTee(teeEthAddress));
    assertFalse(registry.isRegisteredTee(address(0xB12)));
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
    // Fully-staged path under EIP-7883 (osaka): stage every cabundle cert, the leaf, AND the COSE attestation
    // signature. This is the only path that keeps every tx below the ~16.78M per-tx gas limit. Without
    // `verifyTeeAttestationSig`, `registerTee` is ~18M (SHA-384 + 1 P-384 verify for the COSE-Sign1, even with
    // Jacobian).
    assertFalse(registry.isRegisteredTee(teeEthAddress));

    bytes32 leafParentHash = _stageCabundle();
    bytes32 leafCertHash = _stageLeaf(leafParentHash);
    _stageAttestation(leafCertHash);

    (bytes memory tbs, bytes memory signature) = _readAttestation();
    uint256 gasBefore = gasleft();
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
    uint256 gasUsed = gasBefore - gasleft();
    // With cabundle + leaf + attestation-sig all staged, registerTee only does CBOR parsing + PCR0/user_data
    // checks + storage write + L2 mirror message. Must stay under the osaka per-tx gas limit (~16.78M); the
    // ceiling below leaves head-room for fixture drift. `forge coverage` inflates gas ~3-4x via its
    // instrumentation, so CI sets FORGE_COVERAGE=1 during coverage runs and this guard skips; the rest of the
    // test still verifies the registerTee flow. The guard still fires under plain `forge test`.
    if (!vm.envOr("FORGE_COVERAGE", false)) {
      assertLt(gasUsed, 10_000_000, "registerTee gas regressed past 10M with full staging");
    }

    assertTrue(registry.isRegisteredTee(teeEthAddress));
  }

  function test_GivenCabundleAndLeafStaged_WhenRegisterTeeIsCalled_ThenTeeIsRegistered() external {
    // Half-staged flow: stage cabundle + leaf cert, but NOT the attestation signature. Under
    // EIP-7883 (osaka) this still leaves `registerTee` doing SHA-384(TBS) + COSE-Sign1 ECDSA
    // inline, which puts it at ~18M — over the ~16.78M osaka per-tx limit. The fully-staged
    // path (`test_GivenFullyStagedAttestation_*`) is the production recommendation;
    // this test exists to document the partially-staged delta vs the no-stage baseline (~30M
    // under Jacobian+osaka).
    bytes32 leafParentHash = _stageCabundle();
    _stageLeaf(leafParentHash);

    (bytes memory tbs, bytes memory signature) = _readAttestation();

    vm.expectEmit(true, false, false, false, address(registry));
    emit TEERegistrationLib.TEEAdded(teeEthAddress, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY, bytes32(0), 0);

    vm.prank(USER);
    uint256 gasBefore = gasleft();
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
    uint256 gasUsed = gasBefore - gasleft();
    // Under Jacobian+osaka: cabundle-only baseline ~30M; cabundle + leaf staged ~18M. Leaf
    // staging is still effective (~12M cheaper) even though the absolute number is over the
    // ~16.78M osaka limit — that's what `verifyTeeAttestationHash`/`verifyTeeAttestationSig`
    // address. The 20M ceiling is a regression guard for leaf staging itself.
    // `forge coverage` inflates gas ~3-4× via its instrumentation; CI sets
    // FORGE_COVERAGE=1 during coverage runs so this guard skips and the rest of
    // the test still verifies the registerTee flow. The guard still fires under
    // plain `forge test` (no instrumentation).
    if (!vm.envOr("FORGE_COVERAGE", false)) {
      assertLt(gasUsed, 20_000_000, "registerTee gas regressed past 20M with leaf staging");
    }

    assertTrue(registry.isRegisteredTee(teeEthAddress));
    (bytes32 boundPcr0,) = registry.$teeBindings(teeEthAddress);
    assertEq(boundPcr0, pcr0Hash);
  }

  function test_GivenCabundleIsNotStaged_WhenRegisterTeeIsCalled_ThenTeeIsRegistered() external {
    // Without pre-staging via `verifyTeeCACert`, `registerTee` must still succeed by walking the cabundle inline
    // — `NitroValidator.verifyCertBundle` calls `CertManager.verifyCACert` for each entry and `verifyClientCert`
    // for the leaf in the same transaction. The single-tx path is more gas-heavy but functionally equivalent;
    // staging is purely a gas-amortization optimisation, not a precondition.
    assertFalse(registry.isRegisteredTee(teeEthAddress));

    (bytes memory tbs, bytes memory signature) = _readAttestation();
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);

    assertTrue(registry.isRegisteredTee(teeEthAddress));
    (bytes32 boundPcr0,) = registry.$teeBindings(teeEthAddress);
    assertEq(boundPcr0, pcr0Hash);
  }

  function test_GivenPcr0IsNotAllowListed_WhenRegisterTeeIsCalled_ThenReverts() external {
    // A registry whose constructor list does not contain the fixture's PCR0 must reject its attestation.
    registry = _newRegistry(Array.from(keccak256("some-other-measurement")), testCertManager, nitroValidator, L2_MIRROR);
    _stageCabundle();
    (bytes memory tbs, bytes memory signature) = _readAttestation();

    vm.expectRevert(abi.encodeWithSelector(Errors.TEERegistration__UnapprovedTEEPcr0.selector, pcr0Hash));
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenAttestationIsStale_WhenRegisterTeeIsCalled_ThenReverts() external {
    _stageCabundle();

    // Warp past `attestationTimestamp + TEE_ATTESTATION_MAX_AGE` so the attestation is older than the registry
    // allows.
    vm.warp(attestationTimestamp + registry.TEE_ATTESTATION_MAX_AGE() + 1);

    (bytes memory tbs, bytes memory signature) = _readAttestation();
    vm.expectRevert(Errors.TEERegistration__StaleTEEAttestation.selector);
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenTeeIsAlreadyRegistered_WhenRegisterTeeIsCalled_ThenReverts() external {
    _stageCabundle();
    (bytes memory tbs, bytes memory signature) = _readAttestation();
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);

    vm.expectRevert(Errors.TEERegistration__AlreadyRegistered.selector);
    registry.registerTee(tbs, signature, teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenTamperedPubKey_WhenRegisterTeeIsCalled_ThenReverts() external {
    // Flipping a bit of an on-curve X almost always produces a coordinate that is not on the secp256k1 curve, so
    // registration rejects it at the on-curve gate before reaching user_data validation. Either failure mode
    // rejects the registration; the on-curve check is the earlier line of defence and is what this test pins.
    _stageCabundle();
    (bytes memory tbs, bytes memory signature) = _readAttestation();

    vm.expectRevert(Errors.TEERegistration__OffCurveTEEPubKey.selector);
    registry.registerTee(tbs, signature, bytes32(uint256(teePubKeyX) ^ 1), teePubKeyY, encPubKeyX, encPubKeyY);
  }

  function test_GivenWrongOnCurvePubKey_WhenRegisterTeeIsCalled_ThenReverts() external {
    // Distinct from `test_GivenTamperedPubKey...`: pass a pubkey that IS on-curve but is NOT the one the
    // attestation committed to. Registration must then fall through to the user_data check and revert with
    // `InvalidTEERegistrationUserData`. We use the secp256k1 generator `(Gx, Gy)` as a known on-curve point
    // distinct from the fixture's pubkey.
    bytes32 generatorX = bytes32(0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798);
    bytes32 generatorY = bytes32(0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8);

    _stageCabundle();
    (bytes memory tbs, bytes memory signature) = _readAttestation();

    vm.expectRevert(Errors.TEERegistration__InvalidTEERegistrationUserData.selector);
    registry.registerTee(tbs, signature, generatorX, generatorY, encPubKeyX, encPubKeyY);
  }

  function test_GivenCorruptedLeafBinding_WhenRegisterTeeIsCalled_ThenFallsBackToTheInlineCheck() external {
    // Core security test for the binding fix. Simulates an attacker who somehow got the staged map set to a leaf
    // hash that doesn't match the leaf embedded in the TBS — e.g., if they managed to sign the TBS with a
    // different (but still AWS-chained) leaf key.
    //
    // Under the binding check in `validateAttestation`, the mismatch forces fallback to the inline
    // `_verifySignature(parent.pubKey, sha384(tbs), sig)` — and `parent.pubKey` is the embedded leaf's pubkey, so
    // a forged signature is caught.
    bytes32 leafCertHash = _stageLeaf(_stageCabundle());
    _stageAttestation(leafCertHash);

    (bytes memory tbs, bytes memory signature) = _readAttestation();
    bytes32 tbsKeccak = keccak256(tbs);

    // Sanity: legitimate staging recorded the real leaf cert hash.
    assertEq(nitroValidator.verifiedAttestationLeaf(tbsKeccak), leafCertHash);

    // Corrupt the binding directly. `verifiedAttestationLeaf` is at storage slot 1 (slot 0 is
    // `attestationSha384`).
    bytes32 wrongLeafHash = keccak256("not-the-embedded-leaf");
    vm.store(address(nitroValidator), keccak256(abi.encode(tbsKeccak, uint256(1))), wrongLeafHash);
    assertEq(nitroValidator.verifiedAttestationLeaf(tbsKeccak), wrongLeafHash);

    // Now call registerTee with a bogus signature. Without the binding equality check, the staged state would skip
    // the inline verify and let registerTee succeed (the attack outcome). With the check, fallback to inline
    // `_verifySignature` catches the forgery.
    vm.expectRevert("invalid sig");
    registry.registerTee(tbs, _flipFirstByte(signature), teePubKeyX, teePubKeyY, encPubKeyX, encPubKeyY);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // helpers
  // ──────────────────────────────────────────────────────────────────────────

  function _newRegistry(ICertManager _certManager, INitroValidator _validator, bytes32 _l2Mirror)
    internal
    returns (TeeRegistry)
  {
    return _newRegistry(Array.from(pcr0Hash), _certManager, _validator, _l2Mirror);
  }

  function _newRegistry(
    bytes32[] memory _pcr0Hashes,
    ICertManager _certManager,
    INitroValidator _validator,
    bytes32 _l2Mirror
  ) internal returns (TeeRegistry) {
    return new TeeRegistry(
      _pcr0Hashes, _certManager, _validator, IRegistry(address(rollupRegistry)), ROLLUP_VERSION, _l2Mirror
    );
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
    bytes memory leaf = vm.readFileBinary(LEAF_CERT_PATH);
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

  /// @dev Flip a bit in the signature so it no longer verifies.
  function _flipFirstByte(bytes memory _signature) internal pure returns (bytes memory flipped) {
    flipped = abi.encodePacked(_signature);
    flipped[0] = bytes1(uint8(flipped[0]) ^ 0x01);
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
