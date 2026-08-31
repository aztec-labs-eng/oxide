// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Errors} from "@periphery/Errors.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {ResolverV2} from "@periphery/ResolverV2.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {HashToG1} from "@periphery/lib/bn254/HashToG1.sol";
import {Pairing} from "@periphery/lib/bn254/Pairing.sol";
import {NonCanonicalInput, R} from "@periphery/lib/bn254/Fp.sol";
import {InvalidDleqProof} from "@periphery/lib/dleq/Dleq.sol";
import {HashToScalar} from "@periphery/lib/rfc9380/HashToScalar.sol";
import {Poseidon2} from "@periphery/lib/poseidon2/Poseidon2.sol";
import {MockDepositPool} from "../registries/mocks/MockDepositPool.sol";
import {ResolverV2TestBase} from "./ResolverV2TestBase.sol";

// Differential test of the v2 resolution module against the TypeScript reference.
//
// The vectors come from `yarn-project/resolver-lib/src/resolution_v2.test.ts`. Regenerate them with
// `OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/resolver-lib test resolution_v2`.
contract ResolverV2Test is ResolverV2TestBase {
  uint256 private constant SECP256K1_N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);

  // ---------------------------------------------------------------------------
  // The full callback over every fixture case
  // ---------------------------------------------------------------------------

  function test_resolveWithProof_acceptsEveryFixtureCase() public {
    for (uint256 i = 0; i < _caseCount(); i++) {
      Case memory c_ = _case(i);
      _registerCase(c_, i);
      bytes memory result = resolver.resolveWithProof(c_.response, abi.encode(c_.node));
      assertEq(result, abi.encode(c_.expectedSipa), string.concat("case ", vm.toString(i)));
    }
  }

  // ---------------------------------------------------------------------------
  // Every intermediate, against the TypeScript reference
  // ---------------------------------------------------------------------------

  function test_transcriptsMatchTheReference() public {
    for (uint256 i = 0; i < _caseCount(); i++) {
      Case memory c_ = _case(i);
      string memory at = string.concat("case ", vm.toString(i));

      bytes memory prefix = resolver.transcriptPrefix(c_.node, c_.a1, c_.b2);
      assertEq(resolver.indexMessage(prefix, c_.day, c_.nonce), c_.msg, string.concat(at, " msg"));

      ResolverV2.Response memory r = resolver.decodeResponse(c_.response);
      assertEq(resolver.proofContext(prefix, c_.p, c_.v, r), c_.ctx, string.concat(at, " ctx"));
    }
  }

  function test_derivationMatchesTheReference() public view {
    for (uint256 i = 0; i < _caseCount(); i++) {
      Case memory c_ = _case(i);
      string memory at = string.concat("case ", vm.toString(i));

      uint256[2] memory p = HashToG1.hashToG1(c_.msg, OxideConstants.DST_INDEX);
      assertEq(p[0], c_.p[0], string.concat(at, " p.x"));
      assertEq(p[1], c_.p[1], string.concat(at, " p.y"));

      bytes memory gtBytes = Pairing.pairingSerialized(c_.v, resolver.pairingKey(c_.b2));
      assertEq(gtBytes, c_.gtBytes, string.concat(at, " gtBytes"));

      uint256 commitmentScalar = HashToScalar.hashToScalar(gtBytes, OxideConstants.DST_BN254, R);
      assertEq(commitmentScalar, c_.commitmentScalar, string.concat(at, " commitmentScalar"));
      uint256 recoveryTweak = HashToScalar.hashToScalar(gtBytes, OxideConstants.DST_SECP, SECP256K1_N);
      assertEq(recoveryTweak, c_.recoveryTweak, string.concat(at, " recoveryTweak"));

      uint256 commitment =
        Poseidon2.hashWithSeparator(OxideConstants.DOM_SEP__SECRET_HASH, commitmentScalar, uint256(c_.l2Address));
      assertEq(bytes32(commitment), c_.recipientCommitment, string.concat(at, " recipientCommitment"));

      address recoveryAddress = resolver.deriveRecoveryAddress(c_.stealthPublicKey, recoveryTweak);
      assertEq(recoveryAddress, c_.recoveryAddress, string.concat(at, " recoveryAddress"));

      bytes memory intentData = abi.encode(c_.recipientCommitment, c_.day, c_.nonce);
      assertEq(intentData, c_.intentData, string.concat(at, " intentData"));
      assertEq(keccak256(intentData), c_.intentHash, string.concat(at, " intentHash"));

      address sipa = SIPAFactory(FACTORY_ADDR)
        .predictSIPA(DEPOSIT_SIPA_V2_IMPL, c_.intentHash, recoveryAddress, ROLLUP_VERSION, true);
      assertEq(sipa, c_.expectedSipa, string.concat(at, " sipa"));
    }
  }

  // ---------------------------------------------------------------------------
  // The rejection matrix (case 0, mutated)
  // ---------------------------------------------------------------------------

  /// @dev Registers case 0 and returns it; each rejection test then mutates one thing.
  function _registeredCaseZero() private returns (Case memory c_) {
    c_ = _case(0);
    _registerCase(c_, 0);
  }

  /// @dev Rebuilds the 224-byte response from parts, so a test can mutate one word.
  function _response(Case memory c_, uint256 vx, uint256 vy, uint256 c, uint256 z, uint256 day, uint256 nonce)
    private
    pure
    returns (bytes memory)
  {
    return abi.encode(vx, vy, c, z, day, nonce, c_.expectedSipa);
  }

  function test_resolveWithProof_revertsOnUnknownName() public {
    Case memory c_ = _registeredCaseZero();
    vm.expectRevert(Errors.Resolver__UserNotFound.selector);
    resolver.resolveWithProof(c_.response, abi.encode(keccak256("unknown-node")));
  }

  function test_resolveWithProof_revertsOnTruncatedResponse() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory truncated = new bytes(223);
    for (uint256 i = 0; i < 223; i++) {
      truncated[i] = c_.response[i];
    }
    vm.expectRevert(abi.encodeWithSelector(Errors.ResolverV2__MalformedResponse.selector, 223));
    resolver.resolveWithProof(truncated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnAppendedByte() public {
    Case memory c_ = _registeredCaseZero();
    vm.expectRevert(abi.encodeWithSelector(Errors.ResolverV2__MalformedResponse.selector, 225));
    resolver.resolveWithProof(bytes.concat(c_.response, hex"00"), abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnNonZeroPadding() public {
    Case memory c_ = _registeredCaseZero();
    // The `day` word's top byte: `abi.decode(uint32)` must reject the dirty upper bits.
    bytes memory dirty = c_.response;
    dirty[4 * 32] = 0x01;
    vm.expectRevert();
    resolver.resolveWithProof(dirty, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnNonceAtMax() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], c_.c, c_.z, c_.day, OxideConstants.MAX_NONCE);
    vm.expectRevert(abi.encodeWithSelector(Errors.ResolverV2__NonceOutOfRange.selector, OxideConstants.MAX_NONCE));
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnStaleDay() public {
    Case memory c_ = _registeredCaseZero();
    vm.warp((uint256(c_.day) + 2) * SECONDS_PER_DAY);
    // forge-lint: disable-next-line(unsafe-typecast)
    vm.expectRevert(abi.encodeWithSelector(Errors.Resolver__StaleProof.selector, c_.day, uint32(c_.day + 2)));
    resolver.resolveWithProof(c_.response, abi.encode(c_.node));
  }

  // Within the midnight grace window two adjacent days are acceptable, so a flipped `day` passes the window
  // check and must die in the transcripts instead.
  function test_resolveWithProof_revertsOnTamperedDayInsideWindow() public {
    Case memory c_ = _registeredCaseZero();
    vm.warp((uint256(c_.day) + 1) * SECONDS_PER_DAY + 10 minutes);
    // The untampered response still verifies at this timestamp.
    resolver.resolveWithProof(c_.response, abi.encode(c_.node));

    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], c_.c, c_.z, uint256(c_.day) + 1, c_.nonce);
    vm.expectRevert(InvalidDleqProof.selector);
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnTamperedNonce() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], c_.c, c_.z, c_.day, uint256(c_.nonce) + 1);
    vm.expectRevert(InvalidDleqProof.selector);
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnTamperedV() public {
    Case memory c_ = _registeredCaseZero();
    // Flipping a bit of V.x leaves the curve with overwhelming probability.
    bytes memory mutated = _response(c_, c_.v[0] ^ 1, c_.v[1], c_.c, c_.z, c_.day, c_.nonce);
    vm.expectRevert(Pairing.InvalidG1Point.selector);
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnTamperedChallenge() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], addmod(c_.c, 1, R), c_.z, c_.day, c_.nonce);
    vm.expectRevert(InvalidDleqProof.selector);
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnNonCanonicalChallenge() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], R, c_.z, c_.day, c_.nonce);
    vm.expectRevert(abi.encodeWithSelector(NonCanonicalInput.selector, R));
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnNonCanonicalResponseScalar() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], c_.c, R, c_.day, c_.nonce);
    vm.expectRevert(abi.encodeWithSelector(NonCanonicalInput.selector, R));
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  // The DLEQ context binds `expectedSIPA`, so a swapped address dies in the proof, before the SIPA equality.
  function test_resolveWithProof_revertsOnTamperedExpectedSipa() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated =
      abi.encode(c_.v[0], c_.v[1], c_.c, c_.z, uint256(c_.day), uint256(c_.nonce), makeAddr("wrongSipa"));
    vm.expectRevert(InvalidDleqProof.selector);
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnRollupVersionMismatch() public {
    Case memory c_ = _registeredCaseZero();
    MockDepositPool(POOL_ADDR).setRollupVersion(ROLLUP_VERSION + 1);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.Resolver__RollupVersionMismatch.selector, ROLLUP_VERSION + 1, ROLLUP_VERSION)
    );
    resolver.resolveWithProof(c_.response, abi.encode(c_.node));
  }

  // A response replayed against another user's record dies in the transcripts: the prefix binds the node and
  // both keys.
  function test_resolveWithProof_revertsOnReplayAgainstAnotherRecord() public {
    Case memory c0 = _case(0);
    _registerCase(c0, 0);
    Case memory c1 = _case(1);
    _registerCase(c1, 1);
    vm.warp(uint256(c0.day) * SECONDS_PER_DAY + 12 hours);
    vm.expectRevert(InvalidDleqProof.selector);
    resolver.resolveWithProof(c0.response, abi.encode(c1.node));
  }

  // ---------------------------------------------------------------------------
  // Gas
  // ---------------------------------------------------------------------------

  function test_gasResolveWithProof() public {
    Case memory c_ = _registeredCaseZero();
    uint256 before = gasleft();
    resolver.resolveWithProof(c_.response, abi.encode(c_.node));
    emit log_named_uint("resolveWithProof gas", before - gasleft());
  }
}

/// @notice The v2 deposit implementation is blessed as its own intent family, so the factory gate that
///         `DepositSubsidyManager` consults admits a v2 clone. The module itself is no longer the gate.
contract ResolverV2BlessedIntentTest is ResolverV2TestBase {
  SIPAFactory private factory;

  function setUp() public override {
    super.setUp();
    factory = SIPAFactory(FACTORY_ADDR);
  }

  function test_poolPointsAtTheV2Implementation() public view {
    assertEq(factory.implementationFor(POOL_ADDR, SIPABase.Intent.DepositV2), DEPOSIT_SIPA_V2_IMPL);
  }

  function test_v2CloneCarriesTheDepositV2Intent() public {
    address clone =
      factory.deploySIPA(DEPOSIT_SIPA_V2_IMPL, keccak256("intent"), makeAddr("recovery"), ROLLUP_VERSION, true);
    assertEq(uint8(factory.sipaIntentOf(clone)), uint8(SIPABase.Intent.DepositV2));
  }

  function test_foreignImplementationCloneCarriesNoIntent() public {
    address clone = factory.deploySIPA(
      makeAddr("foreignImplementation"), keccak256("intent"), makeAddr("recovery"), ROLLUP_VERSION, true
    );
    assertEq(uint8(factory.sipaIntentOf(clone)), uint8(SIPABase.Intent.None));
  }
}
