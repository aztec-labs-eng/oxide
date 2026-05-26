// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TEEPortal} from "@oxide/TEEPortal.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {
    INitroValidator,
    TEERegistrationLib
} from "@oxide/lib/TEERegistrationLib.sol";
import {TestCertManager} from "@test/oxide/fixtures/TestCertManager.sol";
import {IPredicate} from "@oxide/IPredicate.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Test, stdJson} from "forge-std/Test.sol";
import {MockPredicate} from "@oxide/mocks/MockPredicate.sol";
import {OxideTestERC20} from "@oxide/mocks/OxideTestERC20.sol";
import {MockProofVerifier} from "@test/oxide/fixtures/MockProofVerifier.sol";
import {MockInbox} from "@test/oxide/fixtures/MockInbox.sol";
import {MockOutbox} from "@test/oxide/fixtures/MockOutbox.sol";
import {MockRegistry} from "@test/oxide/fixtures/MockRegistry.sol";
import {MockRollup} from "@test/oxide/fixtures/MockRollup.sol";
import {
    NitroValidator as OxideNitroValidator
} from "@oxide/lib/NitroValidator.sol";

interface ITestNitroValidator is INitroValidator {
    function decodeAttestationTbs(
        bytes memory attestation
    )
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
 *
 * Workflow:
 *   1. `node ../yarn-project/tee-attestation/dest/fixtures/gen_test_attestation.js \
 *         --cabundleCount 2 --out test/oxide/fixtures/test_attestation`
 *      (See `test/oxide/fixtures/test_attestation/README.md` for the canonical command.)
 *   2. Tests load the committed fixture, deploy TestCertManager with the recorded root args,
 *      deploy the portal under arbitrary bridge wiring (this test fixture's PCR0 is not
 *      deployment-specific), warp to within the cert validity window, and exercise the
 *      registration entry points.
 */
contract TEEPortalRegisterTEETest is Test {
    using stdJson for string;

    bytes32 internal constant L2_BRIDGE = bytes32(uint256(0xb12d));
    uint256 internal constant ROLLUP_VERSION = 7;

    address internal constant OWNER = address(0x0FFE);
    address internal constant USER = address(0xA11CE);
    uint256 internal constant RATE = 1 ether;
    uint256 internal constant GLOBAL_LIMIT = 500_000 ether;
    uint256 internal constant TX_LIMIT = 2500 ether;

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
    event TEECACertVerified(
        bytes32 indexed certHash,
        bytes32 indexed parentCertHash
    );
    event TEEClientCertVerified(
        bytes32 indexed certHash,
        bytes32 indexed parentCertHash
    );

    TEEPortal internal portal;
    OxideTestERC20 internal underlying;
    MockInbox internal inbox;
    MockOutbox internal outbox;
    MockRollup internal rollup;
    MockRegistry internal registry;
    MockProofVerifier internal frozenNotesEscapeDoorVerifier;
    MockProofVerifier internal frozenMessageEscapeDoorVerifier;
    MockPredicate internal predicate;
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
        string memory summary = vm.readFile(
            "test/oxide/fixtures/test_attestation/summary.json"
        );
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

        string memory rootArgs = vm.readFile(
            "test/oxide/fixtures/test_attestation/root_args.json"
        );
        testCertManager = ICertManager(
            address(new TestCertManager(_readRootArgs(rootArgs)))
        );
        nitroValidator = ITestNitroValidator(
            address(new OxideNitroValidator(testCertManager))
        );

        underlying = new OxideTestERC20("Test", "TST", address(this));
        inbox = new MockInbox();
        outbox = new MockOutbox();
        rollup = new MockRollup();
        registry = new MockRegistry();
        frozenNotesEscapeDoorVerifier = new MockProofVerifier();
        frozenMessageEscapeDoorVerifier = new MockProofVerifier();
        predicate = new MockPredicate(true);

        portal = new TEEPortal(
            OWNER,
            testCertManager,
            INitroValidator(address(nitroValidator)),
            IPredicate(address(predicate)),
            IERC20(address(underlying)),
            TEEPortal.AztecWiring({
                inbox: IInbox(address(inbox)),
                outbox: IOutbox(address(outbox)),
                rollup: IRollup(address(rollup)),
                registry: IRegistry(address(registry)),
                frozenNotesEscapeDoorVerifier: IVerifier(
                    address(frozenNotesEscapeDoorVerifier)
                ),
                frozenMessageEscapeDoorVerifier: IVerifier(
                    address(frozenMessageEscapeDoorVerifier)
                ),
                rollupVersion: ROLLUP_VERSION
            }),
            RATE,
            GLOBAL_LIMIT,
            TX_LIMIT
        );
    }

    // ──────────────────────────────────────────────────────────────────────────
    // approveTeePcr0 / verifyTeeCACert
    // ──────────────────────────────────────────────────────────────────────────

    function test_GivenCertIsSubmitted_WhenVerifyTeeCACertIsCalled() external {
        // The fixture's `cabundle/00.der` is signed by the test root. TestCertManager has the root
        // pre-saved by its constructor, so verifying the first cabundle entry against the root must
        // succeed and emit `TEECACertVerified`.
        bytes memory cert = vm.readFileBinary(
            "test/oxide/fixtures/test_attestation/cabundle/00.der"
        );

        vm.expectEmit(true, true, false, false, address(portal));
        emit TEECACertVerified(keccak256(cert), rootCertHash);

        bytes32 certHash = portal.verifyTeeCACert(cert, rootCertHash);
        assertEq(certHash, keccak256(cert));
    }

    function test_GivenAllCabundleStaged_WhenVerifyTeeClientCertIsCalled()
        external
    {
        // Stage every cabundle intermediate first; the leaf is signed by the last one, so
        // `verifyTeeClientCert` against its hash must succeed and emit `TEEClientCertVerified`.
        bytes32 parentHash = _stageCabundle();
        bytes memory leaf = vm.readFileBinary(
            "test/oxide/fixtures/test_attestation/leaf.der"
        );

        vm.expectEmit(true, true, false, false, address(portal));
        emit TEEClientCertVerified(keccak256(leaf), parentHash);

        bytes32 certHash = portal.verifyTeeClientCert(leaf, parentHash);
        assertEq(certHash, keccak256(leaf));
    }

    function test_GivenParentUnstaged_WhenVerifyTeeClientCertIsCalled()
        external
    {
        // The leaf's parent is the last cabundle entry, so without staging the intermediates it is
        // not in the cert manager. `CertManager._verifyCert` reverts with `parent cert unverified`.
        bytes memory leaf = vm.readFileBinary(
            "test/oxide/fixtures/test_attestation/leaf.der"
        );
        bytes memory lastIntermediate = vm.readFileBinary(
            _cabundlePath(cabundleCount - 1)
        );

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
        vm.expectRevert(TEERegistrationLib.ZeroTEEPcr0Hash.selector);
        vm.prank(OWNER);
        portal.approveTeePcr0(bytes32(0));
    }

    // ──────────────────────────────────────────────────────────────────────────
    // verifyTeeAttestationHash / verifyTeeAttestationSig
    //
    // Security properties under test:
    //   - staged signature must verify against the staged leaf cert's pubkey
    //   - staged leaf must be a client cert, not a CA (Nitro COSE-Sign1 invariant)
    //   - registration of the staged TBS hash binds to the leaf cert hash, not just a bool
    //   - `validateAttestation` requires staged-leaf hash == embedded-leaf hash before skipping
    //     the inline COSE verify (otherwise any AWS-chained leaf key holder could forge the bypass)
    // ──────────────────────────────────────────────────────────────────────────

    function test_GivenLegitimateStaging_WhenVerifyTeeAttestationSig_BindsToLeafCertHash()
        external
    {
        // Positive control: a legitimate two-stage pre-verify records the leaf cert hash in
        // `verifiedAttestationLeaf` — `validateAttestation` later uses this to confirm the staged
        // leaf matches the leaf cert embedded in the TBS.
        bytes32 leafParentHash = _stageCabundle();
        bytes32 leafCertHash = _stageLeaf(leafParentHash);

        (bytes memory tbs, bytes memory signature) = _attestation();
        bytes32 tbsKeccak = portal.verifyTeeAttestationHash(tbs);
        portal.verifyTeeAttestationSig(tbsKeccak, signature, leafCertHash);

        assertEq(
            OxideNitroValidator(address(nitroValidator))
                .verifiedAttestationLeaf(tbsKeccak),
            leafCertHash,
            "staging must bind tbs hash -> leaf cert hash"
        );
    }

    function test_GivenWrongSignature_WhenVerifyTeeAttestationSig_Reverts()
        external
    {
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

    function test_GivenCALeafHash_WhenVerifyTeeAttestationSig_Reverts()
        external
    {
        // Nitro COSE-Sign1 is always signed by an enclave leaf (client cert). Even if a holder of an
        // AWS-chained CA cert's key could produce a valid signature, staging with a CA hash must
        // revert — defense in depth for the leaf-binding check in `validateAttestation`.
        _stageCabundle();
        bytes memory caCert = vm.readFileBinary(
            _cabundlePath(cabundleCount - 1)
        ); // CA, not leaf
        bytes32 caCertHash = keccak256(caCert);

        (bytes memory tbs, bytes memory signature) = _attestation();
        bytes32 tbsKeccak = portal.verifyTeeAttestationHash(tbs);

        vm.expectRevert("expected client cert, not CA");
        portal.verifyTeeAttestationSig(tbsKeccak, signature, caCertHash);
    }

    function test_GivenTbsHashNotStaged_WhenVerifyTeeAttestationSig_Reverts()
        external
    {
        // The two staging steps must run in order; `verifyTeeAttestationSig` reverts if the SHA-384
        // hash for the TBS hasn't been cached yet.
        bytes32 leafParentHash = _stageCabundle();
        bytes32 leafCertHash = _stageLeaf(leafParentHash);

        (bytes memory tbs, bytes memory signature) = _attestation();
        bytes32 tbsKeccak = keccak256(tbs); // hash NOT staged

        vm.expectRevert("tbs hash not staged");
        portal.verifyTeeAttestationSig(tbsKeccak, signature, leafCertHash);
    }

    function test_GivenCorruptedLeafBinding_WhenRegisterTee_FallsBackToInlineCheck()
        external
    {
        // Core security test for the binding fix. Simulates an attacker who somehow got the staged
        // map set to a leaf hash that doesn't match the leaf embedded in the TBS — e.g., if they
        // managed to sign the TBS with a different (but still AWS-chained) leaf key.
        //
        // Under the binding check in `validateAttestation`, the mismatch forces fallback to the
        // inline `_verifySignature(parent.pubKey, sha384(tbs), sig)` — and `parent.pubKey` is the
        // embedded leaf's pubkey, so a forged signature is caught.
        _initialize();
        _approvePcr0();
        bytes32 leafParentHash = _stageCabundle();
        bytes32 leafCertHash = _stageLeaf(leafParentHash);
        _stageAttestation(leafCertHash);

        (bytes memory tbs, bytes memory signature) = _attestation();
        bytes32 tbsKeccak = keccak256(tbs);

        // Sanity: legitimate staging recorded the real leaf cert hash.
        assertEq(
            OxideNitroValidator(address(nitroValidator))
                .verifiedAttestationLeaf(tbsKeccak),
            leafCertHash
        );

        // Corrupt the binding directly. `verifiedAttestationLeaf` is at storage slot 1
        // (slot 0 is `attestationSha384`).
        bytes32 wrongLeafHash = keccak256("not-the-embedded-leaf");
        bytes32 slot = keccak256(abi.encode(tbsKeccak, uint256(1)));
        vm.store(address(nitroValidator), slot, wrongLeafHash);
        assertEq(
            OxideNitroValidator(address(nitroValidator))
                .verifiedAttestationLeaf(tbsKeccak),
            wrongLeafHash
        );

        // Now call registerTee with a bogus signature. Without the binding equality check, the
        // staged state would skip the inline verify and let registerTee succeed (the attack
        // outcome). With the check, fallback to inline `_verifySignature` catches the forgery.
        bytes memory bogusSig = abi.encodePacked(signature);
        bogusSig[0] = bytes1(uint8(bogusSig[0]) ^ 0x01);

        vm.expectRevert("invalid sig");
        portal.registerTee(
            tbs,
            bogusSig,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY
        );
    }

    // ──────────────────────────────────────────────────────────────────────────
    // registerTee
    // ──────────────────────────────────────────────────────────────────────────

    function test_GivenValidNitroAttestation_WhenRegisterTeeIsCalled()
        external
    {
        // Happy path: registration is permissionless, so we drive the call from a non-owner USER and
        // assert the binding is recorded plus the L2 mirror message is enqueued via `TEEAdded`.
        _initialize();
        _approvePcr0();
        _stageCabundle();

        (bytes memory tbs, bytes memory signature) = _attestation();

        vm.expectEmit(true, false, false, false, address(portal));
        emit TEEAdded(
            teeEthAddress,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY,
            bytes32(0),
            0
        );

        vm.prank(USER);
        portal.registerTee(
            tbs,
            signature,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY
        );

        assertTrue(portal.isTeeActive(teeEthAddress));
        assertFalse(portal.isTeeActive(address(0xB12)));
        (bytes32 pcr0Hash, TEERegistrationLib.TEEKeys memory keys) = portal
            .$teeBindings(teeEthAddress);
        assertEq(pcr0Hash, keccak256(pcr0));
        assertEq(keys.pubKeyX, teePubKeyX);
        assertEq(keys.pubKeyY, teePubKeyY);
        assertEq(keys.encPubKeyX, encPubKeyX);
        assertEq(keys.encPubKeyY, encPubKeyY);
    }

    function test_GivenCabundleAndLeafStaged_WhenRegisterTeeIsCalled()
        external
    {
        // Half-staged flow: stage cabundle + leaf cert, but NOT the attestation signature. Under
        // EIP-7883 (osaka) this still leaves `registerTee` doing SHA-384(TBS) + COSE-Sign1 ECDSA
        // inline, which puts it at ~18M — over the ~16.78M osaka per-tx limit. The fully-staged
        // path (`test_GivenAllStagedIncludingAttestationSig_*`) is the production recommendation;
        // this test exists to document the partially-staged delta vs the no-stage baseline (~30M
        // under Jacobian+osaka).
        _initialize();
        _approvePcr0();
        bytes32 leafParentHash = _stageCabundle();
        _stageLeaf(leafParentHash);

        (bytes memory tbs, bytes memory signature) = _attestation();

        vm.expectEmit(true, false, false, false, address(portal));
        emit TEEAdded(
            teeEthAddress,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY,
            bytes32(0),
            0
        );

        vm.prank(USER);
        uint256 gasBefore = gasleft();
        portal.registerTee(
            tbs,
            signature,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY
        );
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
            assertLt(
                gasUsed,
                20_000_000,
                "registerTee gas regressed past 20M with leaf staging"
            );
        }

        assertTrue(portal.isTeeActive(teeEthAddress));
        (bytes32 pcr0Hash, TEERegistrationLib.TEEKeys memory keys) = portal
            .$teeBindings(teeEthAddress);
        assertEq(pcr0Hash, keccak256(pcr0));
        assertEq(keys.pubKeyX, teePubKeyX);
        assertEq(keys.pubKeyY, teePubKeyY);
        assertEq(keys.encPubKeyX, encPubKeyX);
        assertEq(keys.encPubKeyY, encPubKeyY);
    }

    function test_GivenAllStagedIncludingAttestationSig_WhenRegisterTeeIsCalled()
        external
    {
        // Fully-staged path under EIP-7883 (osaka): stage every cabundle cert, the leaf, AND the COSE
        // attestation signature. This is the only path that keeps every tx below the ~16.78M per-tx
        // gas limit. Without `verifyTeeAttestationSig`, `registerTee` is ~18M (SHA-384 + 1 P-384 verify
        // for the COSE-Sign1, even with Jacobian).
        _initialize();
        _approvePcr0();
        bytes32 leafParentHash = _stageCabundle();
        bytes32 leafCertHash = _stageLeaf(leafParentHash);
        _stageAttestation(leafCertHash);

        (bytes memory tbs, bytes memory signature) = _attestation();

        vm.expectEmit(true, false, false, false, address(portal));
        emit TEEAdded(
            teeEthAddress,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY,
            bytes32(0),
            0
        );

        vm.prank(USER);
        uint256 gasBefore = gasleft();
        portal.registerTee(
            tbs,
            signature,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY
        );
        uint256 gasUsed = gasBefore - gasleft();
        // With cabundle + leaf + attestation-sig all staged, registerTee only does CBOR parsing +
        // PCR0/user_data checks + storage write + L2 mirror message. Must stay under the osaka per-tx
        // gas limit (~16.78M); the ceiling below leaves head-room for fixture drift.
        // See note above re: FORGE_COVERAGE — gas guards skip under coverage instrumentation.
        if (!vm.envOr("FORGE_COVERAGE", false)) {
            assertLt(
                gasUsed,
                10_000_000,
                "registerTee gas regressed past 10M with full staging"
            );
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
        portal.registerTee(
            tbs,
            signature,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY
        );

        assertTrue(portal.isTeeActive(teeEthAddress));
        (bytes32 pcr0Hash, TEERegistrationLib.TEEKeys memory keys) = portal
            .$teeBindings(teeEthAddress);
        assertEq(pcr0Hash, keccak256(pcr0));
        assertEq(keys.pubKeyX, teePubKeyX);
        assertEq(keys.pubKeyY, teePubKeyY);
        assertEq(keys.encPubKeyX, encPubKeyX);
        assertEq(keys.encPubKeyY, encPubKeyY);
    }

    function test_GivenPortalIsUninitialized_WhenRegisterTeeIsCalled()
        external
    {
        // `Uninitialized()` fires before any attestation parsing, so we don't need to stage the
        // cabundle or approve PCR0 here.
        (bytes memory tbs, bytes memory signature) = _attestation();
        vm.expectRevert(TEEPortal.Uninitialized.selector);
        portal.registerTee(
            tbs,
            signature,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY
        );
    }

    function test_GivenPcr0IsNotApproved_WhenRegisterTeeIsCalled() external {
        _initialize();
        _stageCabundle();

        (bytes memory tbs, bytes memory signature) = _attestation();
        vm.expectRevert(
            abi.encodeWithSelector(
                TEERegistrationLib.UnapprovedTEEPcr0.selector,
                keccak256(pcr0)
            )
        );
        portal.registerTee(
            tbs,
            signature,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY
        );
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
        vm.expectRevert(TEERegistrationLib.StaleTEEAttestation.selector);
        portal.registerTee(
            tbs,
            signature,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY
        );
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

        vm.expectRevert(TEERegistrationLib.OffCurveTEEPubKey.selector);
        portal.registerTee(
            tbs,
            signature,
            wrongPubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY
        );
    }

    function test_GivenWrongOnCurvePubKey_WhenRegisterTeeIsCalled() external {
        // Distinct from `test_GivenTamperedPubKey...`: pass a pubkey that IS on-curve but is NOT the
        // one the attestation committed to. Registration must then fall through to the user_data
        // check and revert with `InvalidTEERegistrationUserData`. We use the secp256k1 generator
        // `(Gx, Gy)` as a known on-curve point distinct from the fixture's pubkey.
        _initialize();
        _approvePcr0();
        _stageCabundle();

        bytes32 generatorX = bytes32(
            0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798
        );
        bytes32 generatorY = bytes32(
            0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8
        );

        (bytes memory tbs, bytes memory signature) = _attestation();

        vm.expectRevert(
            TEERegistrationLib.InvalidTEERegistrationUserData.selector
        );
        portal.registerTee(
            tbs,
            signature,
            generatorX,
            generatorY,
            encPubKeyX,
            encPubKeyY
        );
    }

    function test_GivenTeeIsAlreadyRegistered_WhenRegisterTeeIsCalled()
        external
    {
        _initialize();
        _approvePcr0();
        _stageCabundle();

        (bytes memory tbs, bytes memory signature) = _attestation();
        portal.registerTee(
            tbs,
            signature,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY
        );

        vm.expectRevert(TEERegistrationLib.AlreadyRegistered.selector);
        portal.registerTee(
            tbs,
            signature,
            teePubKeyX,
            teePubKeyY,
            encPubKeyX,
            encPubKeyY
        );
    }

    // ──────────────────────────────────────────────────────────────────────────
    // helpers
    // ──────────────────────────────────────────────────────────────────────────

    function _initialize() internal {
        vm.prank(OWNER);
        portal.initialize(L2_BRIDGE);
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
            parentHash = portal.verifyTeeCACert(
                vm.readFileBinary(_cabundlePath(i)),
                parentHash
            );
        }
    }

    /// @dev Stage the leaf cert too — only callable after `_stageCabundle()`. Pass the parent hash
    ///      returned by `_stageCabundle()` (i.e. `keccak256(lastIntermediate)`).
    function _stageLeaf(
        bytes32 _parentHash
    ) internal returns (bytes32 leafCertHash) {
        bytes memory leaf = vm.readFileBinary(
            "test/oxide/fixtures/test_attestation/leaf.der"
        );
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
        string memory padded = _i < 10
            ? string.concat("0", vm.toString(_i))
            : vm.toString(_i);
        return
            string.concat(
                "test/oxide/fixtures/test_attestation/cabundle/",
                padded,
                ".der"
            );
    }

    function _attestation()
        internal
        view
        returns (bytes memory tbs, bytes memory signature)
    {
        bytes memory attestation = vm.readFileBinary(
            "test/oxide/fixtures/test_attestation/attestation.cose"
        );
        return nitroValidator.decodeAttestationTbs(attestation);
    }

    function _readRootArgs(
        string memory _json
    ) internal view returns (TestCertManager.RootCaConstants memory r) {
        r.certHash = _json.readBytes32(".certHash");
        r.notAfter = uint64(vm.parseUint(_json.readString(".notAfter")));
        int256 mpl = vm.parseInt(_json.readString(".maxPathLen"));
        r.maxPathLen = int64(mpl);
        r.subjectHash = _json.readBytes32(".subjectHash");
        r.pubKey = _json.readBytes(".pubKey");
    }
}
