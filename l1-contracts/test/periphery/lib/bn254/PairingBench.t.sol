// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {P} from "@periphery/lib/bn254/Fp.sol";
import {Fp12} from "@periphery/lib/bn254/Fp12.sol";
import {Fp2} from "@periphery/lib/bn254/Fp2.sol";
import {Fp6} from "@periphery/lib/bn254/Fp6.sol";
import {Pairing} from "@periphery/lib/bn254/Pairing.sol";

/**
 * @notice Measures the pairing, so the resolution path can be sized against the node `eth_call` cap.
 *
 * The pairing runs behind an external call, which keeps fixture parsing out of the number.
 *
 * The loop benches below attribute that cost. They compare a called Fp2 product against the same
 * arithmetic written inline, against a single `mulmod`, and against an empty loop. The gap between them is
 * Solidity's own overhead rather than modular arithmetic, which is what any later optimisation has to
 * attack. Keep them: without the baselines the pairing number says nothing about where the gas goes.
 */
contract PairingHarness {
  function pairing(uint256[2] memory p, uint256[4] memory q) external view returns (uint256[12] memory) {
    return Pairing.pairing(p, q);
  }

  function pairingSerialized(uint256[2] memory p, uint256[4] memory q) external view returns (bytes memory) {
    return Pairing.pairingSerialized(p, q);
  }

  function fp12Mul(uint256[12] memory a, uint256[12] memory b) external pure returns (uint256[12] memory) {
    return Fp12.mul(a, b);
  }

  function fp12Sqr(uint256[12] memory a) external pure returns (uint256[12] memory) {
    return Fp12.sqr(a);
  }

  function fp12Mul034(uint256[12] memory a, uint256[6] memory l) external pure returns (uint256[12] memory) {
    return Fp12.mul034(a, l);
  }

  function fp12CyclotomicSquare(uint256[12] memory a) external pure returns (uint256[12] memory) {
    return Fp12.cyclotomicSquare(a);
  }

  function fp6Mul(uint256[6] memory a, uint256[6] memory b) external pure returns (uint256[6] memory) {
    return Fp6.mul(a, b);
  }

  /// @dev Repeats the operation so the marginal cost is read without the external-call overhead.
  function fp6MulLoop(uint256[6] memory a, uint256 n) external pure returns (uint256[6] memory r) {
    r = a;
    for (uint256 i = 0; i < n; i++) {
      r = Fp6.mul(r, a);
    }
  }

  function emptyLoop(uint256 n) external pure returns (uint256 acc) {
    for (uint256 i = 0; i < n; i++) {
      acc += i;
    }
  }

  function mulmodLoop(uint256 a, uint256 n) external pure returns (uint256 r) {
    uint256 pp = P;
    r = a;
    for (uint256 i = 0; i < n; i++) {
      r = mulmod(r, a, pp);
    }
  }

  /// @dev The same Karatsuba product written inline, to separate arithmetic cost from call overhead.
  function fp2MulInlineLoop(uint256 a0, uint256 a1, uint256 n) external pure returns (uint256, uint256) {
    uint256 pp = P;
    uint256 r0 = a0;
    uint256 r1 = a1;
    for (uint256 i = 0; i < n; i++) {
      uint256 t0 = mulmod(r0, a0, pp);
      uint256 t1 = mulmod(r1, a1, pp);
      uint256 cross = mulmod(addmod(r0, r1, pp), addmod(a0, a1, pp), pp);
      r0 = addmod(t0, pp - t1, pp);
      r1 = addmod(cross, pp - addmod(t0, t1, pp), pp);
    }
    return (r0, r1);
  }

  function fp2MulLoop(uint256 a0, uint256 a1, uint256 n) external pure returns (uint256, uint256) {
    uint256 r0 = a0;
    uint256 r1 = a1;
    for (uint256 i = 0; i < n; i++) {
      (r0, r1) = Fp2.mul(r0, r1, a0, a1);
    }
    return (r0, r1);
  }
}

contract PairingBenchTest is Test {
  /// @dev The node `eth_call` cap the resolution path must stay under. `resolveWithProof` is a view call.
  uint256 private constant ETH_CALL_CAP = 50_000_000;

  PairingHarness private harness;
  uint256[2] private p;
  uint256[4] private q;

  function setUp() public {
    harness = new PairingHarness();
    string memory json = vm.readFile("test/fixtures/bn254_vectors.json");
    bytes32[] memory g1 = vm.parseJsonBytes32Array(json, ".pairings[2].g1");
    bytes32[] memory g2 = vm.parseJsonBytes32Array(json, ".pairings[2].g2");
    p = [uint256(g1[0]), uint256(g1[1])];
    q = [uint256(g2[0]), uint256(g2[1]), uint256(g2[2]), uint256(g2[3])];
  }

  function test_benchPairing() public {
    uint256 before = gasleft();
    harness.pairing(p, q);
    uint256 used = before - gasleft();
    emit log_named_uint("pairing gas", used);
    assertLt(used, ETH_CALL_CAP, "one pairing exceeds the eth_call cap");
  }

  /// @dev The per-operation costs, with the call overhead of the harness subtracted out.
  function test_benchOperations() public {
    uint256[12] memory a;
    uint256[12] memory b;
    uint256[6] memory l;
    for (uint256 i = 0; i < 12; i++) {
      a[i] = 0x1234567 + i;
      b[i] = 0x89abcde + i;
    }
    for (uint256 i = 0; i < 6; i++) {
      l[i] = 0x2468ace + i;
    }

    uint256 g = gasleft();
    harness.fp12Mul(a, b);
    emit log_named_uint("fp12Mul     x  94", g - gasleft());

    g = gasleft();
    harness.fp12Sqr(a);
    emit log_named_uint("fp12Sqr     x  65", g - gasleft());

    g = gasleft();
    harness.fp12Mul034(a, l);
    emit log_named_uint("fp12Mul034  x  88", g - gasleft());

    g = gasleft();
    harness.fp12CyclotomicSquare(a);
    emit log_named_uint("fp12CycSqr  x 197", g - gasleft());

    uint256[6] memory six = [l[0], l[1], l[2], l[3], l[4], l[5]];

    g = gasleft();
    harness.fp6MulLoop(six, 1);
    uint256 one = g - gasleft();
    g = gasleft();
    harness.fp6MulLoop(six, 101);
    uint256 hundredOne = g - gasleft();
    emit log_named_uint("fp6Mul marginal", (hundredOne - one) / 100);

    g = gasleft();
    harness.fp2MulLoop(l[0], l[1], 1);
    one = g - gasleft();
    g = gasleft();
    harness.fp2MulLoop(l[0], l[1], 101);
    hundredOne = g - gasleft();
    emit log_named_uint("fp2Mul marginal", (hundredOne - one) / 100);

    g = gasleft();
    harness.fp2MulInlineLoop(l[0], l[1], 1);
    one = g - gasleft();
    g = gasleft();
    harness.fp2MulInlineLoop(l[0], l[1], 101);
    hundredOne = g - gasleft();
    emit log_named_uint("fp2Mul inline marginal", (hundredOne - one) / 100);

    g = gasleft();
    harness.emptyLoop(1);
    one = g - gasleft();
    g = gasleft();
    harness.emptyLoop(101);
    hundredOne = g - gasleft();
    emit log_named_uint("empty loop marginal", (hundredOne - one) / 100);

    g = gasleft();
    harness.mulmodLoop(l[0], 1);
    one = g - gasleft();
    g = gasleft();
    harness.mulmodLoop(l[0], 101);
    hundredOne = g - gasleft();
    emit log_named_uint("one mulmod marginal", (hundredOne - one) / 100);
  }

  function test_benchPairingSerialized() public {
    uint256 before = gasleft();
    harness.pairingSerialized(p, q);
    uint256 used = before - gasleft();
    emit log_named_uint("pairing + ser gas", used);
    assertLt(used, ETH_CALL_CAP, "pairing with serialization exceeds the eth_call cap");
  }
}
