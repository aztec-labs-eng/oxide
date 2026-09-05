// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {deployTestNameRegistry} from "@test/helpers/TestNameRegistry.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {CertManager} from "@core/lib/CertManager.sol";
import {NitroValidator} from "@core/lib/NitroValidator.sol";
import {CborElement, LibCborElement} from "@nitro-validator/CborDecode.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {INitroValidator, TEERegistrationLib} from "@core/lib/TEERegistrationLib.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IHaveVersion, IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {MockProofVerifier} from "@test/fixtures/MockProofVerifier.sol";
import {MockInbox} from "@test/fixtures/MockInbox.sol";
import {MockOutbox} from "@test/fixtures/MockOutbox.sol";
import {MockRegistry} from "@test/fixtures/MockRegistry.sol";
import {MockRollup} from "@test/fixtures/MockRollup.sol";
import {Errors} from "@core/lib/Errors.sol";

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
contract OxidePortalRegisterTEERealNitroTest is Test {
  // Live values from `sample_attestation/rpc_result.json` + `payload.json`.
  uint64 internal constant FIXTURE_TIMESTAMP_MILLIS = 1_779_963_864_046;
  bytes internal constant FIXTURE_PCR0 =
    hex"25f70b2d696c015bd27f375c802265804a55ab185487e3f2a0f99fdeb16f71d17e5cd99eceb6b089bf5d39bced50bf3d";
  bytes32 internal constant FIXTURE_USER_DATA = 0x2b524bb4a746675d462c482e415f9dea60bc0e0c31ef85cc7207f890134c5fd1;
  bytes32 internal constant FIXTURE_PUBLIC_KEY_X = 0xcb449a55ad97779f408279211fd70a82f9cf501f487a2681804ac3346b5d1d46;
  bytes32 internal constant FIXTURE_PUBLIC_KEY_Y = 0xf62abe09400b2c39a4dcf583ed170378e25b5f5316968599ab6da7b055a5c0f9;
  // Eth address derived from the signing pubkey above as `keccak256(pubKeyX || pubKeyY)[12:]`.
  address internal constant FIXTURE_TEE = 0x63cFD76CdA78c8b4b77541e6962343BC5c96c8AE;
  // P-256 encryption pubkey split into (X, Y).
  bytes32 internal constant FIXTURE_ENC_PUB_KEY_X = 0xee9569836aa098c9a8cd87b6f27437ab7736022da38902400371a286f0a667f5;
  bytes32 internal constant FIXTURE_ENC_PUB_KEY_Y = 0x5d3b9c0e4f7a2bd14e96f8c7a25b3df9e8c0a162b574d3f80a91cb3a78e6f124;

  address internal constant OWNER = address(0x0FFE);
  bytes32 internal constant L2_PORTAL = bytes32(uint256(0xB12D6E));
  uint256 internal constant ROLLUP_VERSION = 7;
  uint256 internal constant RATE = 1 ether;
  uint256 internal constant GLOBAL_LIMIT = 500_000 ether;

  OxidePortal internal portal;
  TestERC20 internal underlying;
  MockInbox internal inbox;
  MockOutbox internal outbox;
  MockRollup internal rollup;
  MockRegistry internal registry;
  MockProofVerifier internal frozenNotesRefundVerifier;
  MockProofVerifier internal frozenDepositRefundVerifier;
  MockProofVerifier internal unprocessedDepositRefundVerifier;
  ICertManager internal awsCertManager;
  IRealNitroValidator internal nitroValidator;

  function setUp() public {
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
    // Use the oxide-forked CertManager (Jacobian-coords ECDSA-P384 verify, ~4.5× cheaper
    // under osaka). AWS root constants are byte-for-byte preserved from upstream.
    awsCertManager = ICertManager(address(new CertManager()));
    // Oxide-forked NitroValidator — same as CertManager swap, this routes the COSE-Sign1
    // attestation verify through ECDSA384Jacobian too.
    nitroValidator = IRealNitroValidator(address(new NitroValidator(awsCertManager)));

    portal = new OxidePortal(
      OWNER,
      address(
        new Pool(
          IRollup(address(rollup)), OWNER, address(deployTestNameRegistry(OWNER)), address(new DepositFeeStore())
        )
      ),
      OxidePortal.FpcFunding({funder: address(0xF9C), cut: 0}),
      awsCertManager,
      nitroValidator,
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

  function test_GivenRealNitroFixture_WhenAttestationIsValidated_ThenStructuralFieldsMatch() external {
    vm.warp(FIXTURE_TIMESTAMP_MILLIS / 1000);

    bytes memory attestation = vm.readFileBinary("test/fixtures/sample_attestation/attestation.cose");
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
    portal.initialize(L2_PORTAL);
    vm.warp(FIXTURE_TIMESTAMP_MILLIS / 1000);

    bytes memory attestation = vm.readFileBinary("test/fixtures/sample_attestation/attestation.cose");
    (bytes memory attestationTbs, bytes memory signature) = nitroValidator.decodeAttestationTbs(attestation);

    vm.prank(OWNER);
    portal.approveTeePcr0(keccak256(FIXTURE_PCR0));

    bytes32 generatorX = bytes32(0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798);
    bytes32 generatorY = bytes32(0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8);

    vm.expectRevert(Errors.TEERegistration__InvalidTEERegistrationUserData.selector);
    portal.registerTee(attestationTbs, signature, generatorX, generatorY, FIXTURE_ENC_PUB_KEY_X, FIXTURE_ENC_PUB_KEY_Y);
  }

  function _slice(bytes memory _data, uint256 _start, uint256 _length) internal pure returns (bytes memory out) {
    out = new bytes(_length);
    for (uint256 i = 0; i < _length; i++) {
      out[i] = _data[_start + i];
    }
  }
}
