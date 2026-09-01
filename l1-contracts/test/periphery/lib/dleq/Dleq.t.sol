// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {NonCanonicalInput, R} from "@periphery/lib/bn254/Fp.sol";
import {Pairing} from "@periphery/lib/bn254/Pairing.sol";
import {CommitmentAtInfinity, Dleq, InvalidContextLength, InvalidDleqProof} from "@periphery/lib/dleq/Dleq.sol";
import {HashToScalar} from "@periphery/lib/rfc9380/HashToScalar.sol";

/**
 * @notice Tests the DLEQ verifier against the SIPA v2 Appendix A conformance vector and the TypeScript prover.
 *
 * The vectors come from `yarn-project/resolver-lib/src/dleq.test.ts`. Regenerate them with
 * `OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/resolver-lib test dleq`.
 */
/// @dev Exposes the internal library externally, so `expectRevert` sees a call frame to unwind.
contract DleqHarness {
  function verify(
    bytes memory ctx,
    uint256[2] memory a1,
    uint256[2] memory p,
    uint256[2] memory v,
    uint256 c,
    uint256 z,
    bytes memory dst
  ) external view {
    Dleq.verify(ctx, a1, p, v, c, z, dst);
  }

  function hashToScalar(bytes memory message, bytes memory dst, uint256 q) external pure returns (uint256) {
    return HashToScalar.hashToScalar(message, dst, q);
  }
}

contract DleqTest is Test {
  /// @dev The proof scalars of the Appendix A conformance vector; fixture case 0 must carry exactly them.
  uint256 private constant APPENDIX_C =
    17_674_091_507_340_912_667_288_374_313_773_412_402_107_232_211_670_676_577_814_300_807_080_951_164_044;
  uint256 private constant APPENDIX_Z =
    1_994_373_772_636_822_866_523_538_891_280_508_357_732_444_868_740_526_960_253_373_810_013_205_758_023;

  struct ProofCase {
    bytes ctx;
    uint256[2] a1;
    uint256[2] p;
    uint256[2] v;
    uint256 c;
    uint256 z;
  }

  string private json;
  DleqHarness private harness;

  function setUp() public {
    json = vm.readFile("test/fixtures/dleq_vectors.json");
    harness = new DleqHarness();
  }

  function test_acceptsEveryFixtureProof() public view {
    uint256 count = vm.parseJsonUint(json, ".count");
    for (uint256 i = 0; i < count; i++) {
      _verify(_case(i));
    }
  }

  function test_caseZeroIsTheAppendixVector() public view {
    ProofCase memory c_ = _case(0);
    assertEq(c_.ctx.length, Dleq.CTX_BYTES, "ctx length");
    assertEq(c_.c, APPENDIX_C, "c");
    assertEq(c_.z, APPENDIX_Z, "z");
  }

  function test_rejectsANonCanonicalChallenge() public {
    ProofCase memory c_ = _case(0);
    c_.c = R;
    vm.expectRevert(abi.encodeWithSelector(NonCanonicalInput.selector, R));
    _verify(c_);
  }

  function test_rejectsANonCanonicalResponse() public {
    ProofCase memory c_ = _case(0);
    c_.z = R;
    vm.expectRevert(abi.encodeWithSelector(NonCanonicalInput.selector, R));
    _verify(c_);
  }

  function test_rejectsAnOffCurveV() public {
    ProofCase memory c_ = _case(0);
    c_.v[0] = c_.v[0] + 1;
    vm.expectRevert(Pairing.InvalidG1Point.selector);
    _verify(c_);
  }

  function test_rejectsAnInfinityV() public {
    ProofCase memory c_ = _case(0);
    c_.v = [uint256(0), uint256(0)];
    vm.expectRevert(Pairing.InvalidG1Point.selector);
    _verify(c_);
  }

  function test_rejectsAFlippedContextByte() public {
    ProofCase memory c_ = _case(0);
    c_.ctx[100] = bytes1(uint8(c_.ctx[100]) ^ 0x01);
    vm.expectRevert(InvalidDleqProof.selector);
    _verify(c_);
  }

  function test_rejectsAMutatedChallenge() public {
    ProofCase memory c_ = _case(0);
    c_.c = addmod(c_.c, 1, R);
    vm.expectRevert(InvalidDleqProof.selector);
    _verify(c_);
  }

  function test_rejectsAMutatedResponse() public {
    ProofCase memory c_ = _case(0);
    c_.z = addmod(c_.z, 1, R);
    vm.expectRevert(InvalidDleqProof.selector);
    _verify(c_);
  }

  function test_rejectsASwappedV() public {
    ProofCase memory c_ = _case(0);
    c_.v = c_.a1;
    vm.expectRevert(InvalidDleqProof.selector);
    _verify(c_);
  }

  function test_rejectsTheWrongDst() public {
    ProofCase memory c_ = _case(0);
    vm.expectRevert(InvalidDleqProof.selector);
    harness.verify(c_.ctx, c_.a1, c_.p, c_.v, c_.c, c_.z, OxideConstants.DST_INDEX);
  }

  /// @dev Case 0 has `A1 = [42]g1`, so `z = 42 * c` makes `[z]g1 - [c]A1` the point at infinity.
  function test_rejectsACommitmentAtInfinity() public {
    ProofCase memory c_ = _case(0);
    c_.c = 5;
    c_.z = 210;
    vm.expectRevert(CommitmentAtInfinity.selector);
    _verify(c_);
  }

  function test_rejectsAWrongContextLength() public {
    ProofCase memory c_ = _case(0);
    c_.ctx = new bytes(431);
    vm.expectRevert(abi.encodeWithSelector(InvalidContextLength.selector, 431));
    _verify(c_);
  }

  function test_hashToScalarMatchesTheReference() public view {
    for (uint256 i = 0; i < 3; i++) {
      string memory at = string.concat(".hashToScalar[", vm.toString(i), "]");
      uint256 out = harness.hashToScalar(
        vm.parseJsonBytes(json, string.concat(at, ".msg")),
        vm.parseJsonBytes(json, string.concat(at, ".dst")),
        vm.parseJsonUint(json, string.concat(at, ".q"))
      );
      assertEq(out, vm.parseJsonUint(json, string.concat(at, ".out")), at);
    }
  }

  function test_gasOneVerify() public {
    ProofCase memory c_ = _case(0);
    uint256 before = gasleft();
    harness.verify(c_.ctx, c_.a1, c_.p, c_.v, c_.c, c_.z, OxideConstants.DST_DLEQ);
    uint256 used = before - gasleft();
    emit log_named_uint("verify gas", used);
  }

  function _verify(ProofCase memory c_) private view {
    harness.verify(c_.ctx, c_.a1, c_.p, c_.v, c_.c, c_.z, OxideConstants.DST_DLEQ);
  }

  function _case(uint256 i) private view returns (ProofCase memory c_) {
    string memory at = string.concat(".cases[", vm.toString(i), "]");
    c_.ctx = vm.parseJsonBytes(json, string.concat(at, ".ctx"));
    c_.a1 = _point(string.concat(at, ".a1"));
    c_.p = _point(string.concat(at, ".p"));
    c_.v = _point(string.concat(at, ".v"));
    c_.c = vm.parseJsonUint(json, string.concat(at, ".c"));
    c_.z = vm.parseJsonUint(json, string.concat(at, ".z"));
  }

  function _point(string memory path) private view returns (uint256[2] memory point) {
    uint256[] memory limbs = vm.parseJsonUintArray(json, path);
    point[0] = limbs[0];
    point[1] = limbs[1];
  }
}
