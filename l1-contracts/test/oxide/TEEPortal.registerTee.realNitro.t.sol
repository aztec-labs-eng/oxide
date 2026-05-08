// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TEEPortal} from "@oxide/TEEPortal.sol";
import {ICertManager, INitroValidator, TeeRegistrationLib} from "@oxide/lib/TeeRegistrationLib.sol";
import {IPredicate} from "@oxide/IPredicate.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";
import {MockPredicate} from "@oxide/mocks/MockPredicate.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {MockForcedExitVerifier} from "@test/oxide/fixtures/MockForcedExitVerifier.sol";
import {MockInbox} from "@test/oxide/fixtures/MockInbox.sol";
import {MockOutbox} from "@test/oxide/fixtures/MockOutbox.sol";
import {MockRegistry} from "@test/oxide/fixtures/MockRegistry.sol";
import {MockRollup} from "@test/oxide/fixtures/MockRollup.sol";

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
 *
 * The fixture's `user_data` is `sha256(domain || pubKeyX || pubKeyY || ethAddr || x25519PubKey ||
 * portal || chainId || l2Bridge || rollupVersion)`. The portal/chainId/l2Bridge/rollupVersion the
 * live enclave committed to aren't recorded alongside the fixture, so the on-chain user_data
 * recomputation can't match what's in the document — `registerTee` reverts with
 * `InvalidTeeRegistrationUserData`. To assert success against this fixture, redeploy the portal
 * at the same address (or use `vm.etch`) under the same chainId/l2Bridge/rollupVersion the
 * enclave was attested with and update FIXTURE_* below to match.
 */
contract TEEPortalRegisterTeeRealNitroTest is Test {
  // Live values from `sample_attestation/rpc_result.json` + `payload.json`.
  uint64 internal constant FIXTURE_TIMESTAMP_MILLIS = 1_778_073_061_362;
  bytes internal constant FIXTURE_PCR0 =
    hex"000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";
  bytes32 internal constant FIXTURE_USER_DATA = 0xdd4e525c798b4cb7a89f0f32301fa78bc5cd29a6f5f55ed411c8e59f4e5f530a;
  bytes32 internal constant FIXTURE_PUBLIC_KEY_X = 0x259ca59f54de7965026c083b01863e7531300736fbf8529651b9b06c7d32e884;
  bytes32 internal constant FIXTURE_PUBLIC_KEY_Y = 0x2556eb0cd67f73c66a201f164393531f3cde46dfcc62ebd038c263722dd6a946;
  // Eth address as reported by the enclave in `rpc_result.json::ethAddress`. NOTE: this doesn't
  // necessarily match `keccak256(FIXTURE_PUBLIC_KEY_X || FIXTURE_PUBLIC_KEY_Y)[12:]` — the rpc
  // fields seem to come from independent sources in this fixture, so we treat the contract's
  // `teeAddressFromPubKey` as the source of truth and only use FIXTURE_TEE for documentation.
  address internal constant FIXTURE_REPORTED_TEE = 0x8D8394E7678A1d627ef7332fEAe92E49AEB06FaE;
  // X25519 encryption pubkey from rpc_result.json `encryptionPublicKey`
  // ("7pVpg6qAmMmozYe28nQ3q3c2Ato4kCQANxoobwpmf1w=" base64).
  bytes32 internal constant FIXTURE_X25519_PUBLIC_KEY =
    0xee9569836aa098c9a8cd87b6f27437ab7736022da38902400371a286f0a667f5;

  address internal constant OWNER = address(0x0FFE);
  bytes32 internal constant L2_BRIDGE = bytes32(uint256(0xB12D6E));
  uint256 internal constant ROLLUP_VERSION = 7;
  uint256 internal constant RATE = 1 ether;
  uint256 internal constant GLOBAL_LIMIT = 500_000 ether;
  uint256 internal constant TX_LIMIT = 2500 ether;

  TEEPortal internal portal;
  TestERC20 internal underlying;
  MockInbox internal inbox;
  MockOutbox internal outbox;
  MockRollup internal rollup;
  MockRegistry internal registry;
  MockForcedExitVerifier internal forcedExitVerifier;
  MockPredicate internal predicate;
  ICertManager internal awsCertManager;
  IRealNitroValidator internal nitroValidator;

  function setUp() public {
    underlying = new TestERC20("Test", "TST", address(this));
    inbox = new MockInbox();
    outbox = new MockOutbox();
    rollup = new MockRollup();
    registry = new MockRegistry();
    forcedExitVerifier = new MockForcedExitVerifier();
    predicate = new MockPredicate(true);
    awsCertManager = ICertManager(deployCode("lib/nitro-validator/out/CertManager.sol/CertManager.json"));
    nitroValidator = IRealNitroValidator(
      deployCode("lib/nitro-validator/out/NitroValidator.sol/NitroValidator.json", abi.encode(address(awsCertManager)))
    );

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
        forcedExitVerifier: IVerifier(address(forcedExitVerifier)),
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
    assertEq(
      _slice(attestationTbs, TeeRegistrationLib.cborStart(ptrs.pcrs[0]), TeeRegistrationLib.cborLength(ptrs.pcrs[0])),
      FIXTURE_PCR0
    );
    // The signing pubkey lives inside `user_data` now, so the top-level Nitro `publicKey` is null.
    assertTrue(TeeRegistrationLib.cborIsNull(ptrs.publicKey));
    assertEq(TeeRegistrationLib.cborLength(ptrs.userData), 32);
    assertEq(
      _slice(attestationTbs, TeeRegistrationLib.cborStart(ptrs.userData), 32), abi.encodePacked(FIXTURE_USER_DATA)
    );
  }

  function test_GivenRealNitroFixture_WhenRegisterTeeIsCalled_ThenUserDataMismatchAgainstTestEnvironment() external {
    // End-to-end through `registerTee` with the real fixture. The fixture commits its `user_data`
    // to the live enclave's deployment context (portal address, chainId, l2Bridge, rollupVersion);
    // those aren't preserved alongside the fixture, so the portal we deploy here computes a
    // different sha256 preimage and the call reverts with InvalidTeeRegistrationUserData.
    //
    // This still gates *every* check ahead of user_data validation on real Nitro plumbing — COSE
    // signature, certificate chain, PCR0 lookup, attestation freshness, eth-address derivation —
    // so the negative case here is real coverage.
    vm.prank(OWNER);
    portal.initialize(L2_BRIDGE);
    vm.warp(FIXTURE_TIMESTAMP_MILLIS / 1000);

    bytes memory attestation = vm.readFileBinary("test/oxide/fixtures/sample_attestation/attestation.cose");
    (bytes memory attestationTbs, bytes memory signature) = nitroValidator.decodeAttestationTbs(attestation);

    vm.prank(OWNER);
    portal.setApprovedTeePcr0(keccak256(FIXTURE_PCR0), true);

    vm.expectRevert(TeeRegistrationLib.InvalidTeeRegistrationUserData.selector);
    portal.registerTee(
      attestationTbs,
      signature,
      FIXTURE_PUBLIC_KEY_X,
      FIXTURE_PUBLIC_KEY_Y,
      FIXTURE_REPORTED_TEE,
      FIXTURE_X25519_PUBLIC_KEY
    );
  }

  function _slice(bytes memory _data, uint256 _start, uint256 _length) internal pure returns (bytes memory out) {
    out = new bytes(_length);
    for (uint256 i = 0; i < _length; i++) {
      out[i] = _data[_start + i];
    }
  }
}
