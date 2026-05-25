// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TEEPortal} from "@oxide/TEEPortal.sol";
import {CertManager} from "@shared-l1/lib/CertManager.sol";
import {NitroValidator} from "@shared-l1/lib/NitroValidator.sol";
import {CborElement, LibCborElement} from "@nitro-validator/CborDecode.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {INitroValidator, TEERegistrationLib} from "@oxide/lib/TEERegistrationLib.sol";
import {IPredicate} from "@oxide/IPredicate.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";
import {MockPredicate} from "@shared-l1/mocks/MockPredicate.sol";
import {OxideTestERC20} from "@shared-l1/mocks/OxideTestERC20.sol";
import {MockProofVerifier} from "@test/oxide/fixtures/MockProofVerifier.sol";
import {MockInbox} from "@test/oxide/fixtures/MockInbox.sol";
import {MockOutbox} from "@test/oxide/fixtures/MockOutbox.sol";
import {MockRegistry} from "@test/oxide/fixtures/MockRegistry.sol";
import {MockRollup} from "@test/oxide/fixtures/MockRollup.sol";

using LibCborElement for CborElement;

interface IRealNitroValidator is INitroValidator {
  function decodeAttestationTbs(bytes memory attestation)
    external
    pure
    returns (bytes memory attestationTbs, bytes memory signature);
}

/**
 * @notice Wires the real AWS Nitro `NitroValidator` against `sample_attestation/attestation.cose`
 *         (live document pulled from a deployed enclave) and asserts the parsed COSE structure +
 *         exercises `registerTee` end-to-end with the new `user_data` format.
 */
contract TEEPortalRegisterTEERealNitroTest is Test {
  // Live values from `sample_attestation/rpc_result.json` + `payload.json`.
  uint64 internal constant FIXTURE_TIMESTAMP_MILLIS = 1_778_073_061_362;
  bytes internal constant FIXTURE_PCR0 =
    hex"000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";
  bytes32 internal constant FIXTURE_USER_DATA = 0xdd4e525c798b4cb7a89f0f32301fa78bc5cd29a6f5f55ed411c8e59f4e5f530a;
  bytes32 internal constant FIXTURE_PUBLIC_KEY_X = 0x259ca59f54de7965026c083b01863e7531300736fbf8529651b9b06c7d32e884;
  bytes32 internal constant FIXTURE_PUBLIC_KEY_Y = 0x2556eb0cd67f73c66a201f164393531f3cde46dfcc62ebd038c263722dd6a946;
  // Eth address as reported by the enclave in `rpc_result.json::ethAddress`. This is the TEE's
  // secp256k1-derived L1 signer identity and is distinct from the Grumpkin key above.
  address internal constant FIXTURE_REPORTED_TEE = 0x8D8394E7678A1d627ef7332fEAe92E49AEB06FaE;
  // P-256 encryption pubkey split into (X, Y). The values are arbitrary — this test only exercises
  // the user_data-mismatch revert path, where the caller-supplied keys deliberately differ from
  // what the attestation committed, so neither coordinate flows into a verified-key code path.
  bytes32 internal constant FIXTURE_ENC_PUB_KEY_X = 0xee9569836aa098c9a8cd87b6f27437ab7736022da38902400371a286f0a667f5;
  bytes32 internal constant FIXTURE_ENC_PUB_KEY_Y = 0x5d3b9c0e4f7a2bd14e96f8c7a25b3df9e8c0a162b574d3f80a91cb3a78e6f124;

  address internal constant OWNER = address(0x0FFE);
  bytes32 internal constant L2_BRIDGE = bytes32(uint256(0xB12D6E));
  uint256 internal constant ROLLUP_VERSION = 7;
  uint256 internal constant RATE = 1 ether;
  uint256 internal constant GLOBAL_LIMIT = 500_000 ether;
  uint256 internal constant TX_LIMIT = 2500 ether;

  TEEPortal internal portal;
  OxideTestERC20 internal underlying;
  MockInbox internal inbox;
  MockOutbox internal outbox;
  MockRollup internal rollup;
  MockRegistry internal registry;
  MockProofVerifier internal frozenNotesEscapeDoorVerifier;
  MockProofVerifier internal frozenMessageEscapeDoorVerifier;
  MockProofVerifier internal unprocessedMessageEscapeDoorVerifier;
  MockPredicate internal predicate;
  ICertManager internal awsCertManager;
  IRealNitroValidator internal nitroValidator;

  function setUp() public {
    underlying = new OxideTestERC20("Test", "TST", address(this));
    inbox = new MockInbox();
    outbox = new MockOutbox();
    rollup = new MockRollup();
    registry = new MockRegistry();
    frozenNotesEscapeDoorVerifier = new MockProofVerifier();
    frozenMessageEscapeDoorVerifier = new MockProofVerifier();
    unprocessedMessageEscapeDoorVerifier = new MockProofVerifier();
    predicate = new MockPredicate(true);
    // Use the oxide-forked CertManager (Jacobian-coords ECDSA-P384 verify, ~4.5× cheaper
    // under osaka). AWS root constants are byte-for-byte preserved from upstream.
    awsCertManager = ICertManager(address(new CertManager()));
    // Oxide-forked NitroValidator — same as CertManager swap, this routes the COSE-Sign1
    // attestation verify through ECDSA384Jacobian too.
    nitroValidator = IRealNitroValidator(address(new NitroValidator(awsCertManager)));

    portal = new TEEPortal(
      OWNER,
      awsCertManager,
      nitroValidator,
      IPredicate(address(predicate)),
      IERC20(address(underlying)),
      TEEPortal.AztecWiring({
        inbox: IInbox(address(inbox)),
        outbox: IOutbox(address(outbox)),
        rollup: IRollup(address(rollup)),
        registry: IRegistry(address(registry)),
        frozenNotesEscapeDoorVerifier: IVerifier(address(frozenNotesEscapeDoorVerifier)),
        frozenMessageEscapeDoorVerifier: IVerifier(address(frozenMessageEscapeDoorVerifier)),
        unprocessedMessageEscapeDoorVerifier: IVerifier(address(unprocessedMessageEscapeDoorVerifier)),
        rollupVersion: ROLLUP_VERSION
      }),
      RATE,
      GLOBAL_LIMIT,
      TX_LIMIT
    );
  }

  function test_GivenRealNitroFixture_WhenAttestationIsValidated_ThenStructuralFieldsMatch() external {
    vm.warp(FIXTURE_TIMESTAMP_MILLIS / 1000);

    bytes memory attestation = vm.readFileBinary("test/oxide/fixtures/sample_attestation/attestation.cose");
    (bytes memory attestationTbs, bytes memory signature) = nitroValidator.decodeAttestationTbs(attestation);
    INitroValidator.Ptrs memory ptrs = nitroValidator.validateAttestation(attestationTbs, signature);

    // Sanity-check that the live AWS Nitro pipeline parsed the document the way we expect.
    assertEq(ptrs.timestamp, FIXTURE_TIMESTAMP_MILLIS);
    assertEq(ptrs.pcrs.length, 16);
    assertEq(_slice(attestationTbs, ptrs.pcrs[0].start(), ptrs.pcrs[0].length()), FIXTURE_PCR0);
    // The secp256k1 signing key and P-256 encryption key are committed inside `user_data`,
    // so the top-level Nitro `publicKey` is intentionally null.
    assertTrue(ptrs.publicKey.isNull());
    assertEq(ptrs.userData.length(), 32);
    assertEq(_slice(attestationTbs, ptrs.userData.start(), 32), abi.encodePacked(FIXTURE_USER_DATA));
  }

  function test_GivenRealNitroFixture_WhenRegisterTeeIsCalled_ThenUserDataMismatchReverts() external {
    // End-to-end through `registerTee` with the real fixture. If any caller-supplied key material
    // differs from what the enclave committed to `user_data`, the portal computes a different
    // sha256 preimage and the call reverts with `InvalidTEERegistrationUserData`. To exercise that
    // specific revert path we feed the secp256k1 generator `(Gx, Gy)` — a known on-curve point
    // that satisfies the earlier on-curve gate but does not match what the attestation committed.
    //
    // This still gates *every* check ahead of user_data validation on real Nitro plumbing — COSE
    // signature, certificate chain, PCR0 lookup, and attestation freshness — so the negative case
    // here is real coverage.
    vm.prank(OWNER);
    portal.initialize(L2_BRIDGE);
    vm.warp(FIXTURE_TIMESTAMP_MILLIS / 1000);

    bytes memory attestation = vm.readFileBinary("test/oxide/fixtures/sample_attestation/attestation.cose");
    (bytes memory attestationTbs, bytes memory signature) = nitroValidator.decodeAttestationTbs(attestation);

    vm.prank(OWNER);
    portal.approveTeePcr0(keccak256(FIXTURE_PCR0));

    bytes32 generatorX = bytes32(0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798);
    bytes32 generatorY = bytes32(0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8);

    vm.expectRevert(TEERegistrationLib.InvalidTEERegistrationUserData.selector);
    portal.registerTee(attestationTbs, signature, generatorX, generatorY, FIXTURE_ENC_PUB_KEY_X, FIXTURE_ENC_PUB_KEY_Y);
  }

  function _slice(bytes memory _data, uint256 _start, uint256 _length) internal pure returns (bytes memory out) {
    out = new bytes(_length);
    for (uint256 i = 0; i < _length; i++) {
      out[i] = _data[_start + i];
    }
  }
}
