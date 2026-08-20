// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {P} from "@periphery/lib/bn254/Fp.sol";

/// @title Element generators and comparisons shared by the BN254 tower property tests.
/// @dev Limbs come from `keccak256(seed, index) mod P`, so one fuzz parameter drives a whole tower element.
abstract contract TowerTestBase is Test {
  function _fp(uint256 seed, uint256 index) internal pure returns (uint256) {
    return uint256(keccak256(abi.encodePacked(seed, index))) % P;
  }

  function _fp2(uint256 seed) internal pure returns (uint256, uint256) {
    return (_fp(seed, 0), _fp(seed, 1));
  }

  function _fp6(uint256 seed) internal pure returns (uint256[6] memory a) {
    for (uint256 i = 0; i < 6; i++) {
      a[i] = _fp(seed, i);
    }
  }

  function _fp12(uint256 seed) internal pure returns (uint256[12] memory a) {
    for (uint256 i = 0; i < 12; i++) {
      a[i] = _fp(seed, i);
    }
  }

  /// @dev `1` in Fp6, as the six-word buffer.
  function _fp6One() internal pure returns (uint256[6] memory a) {
    a[0] = 1;
  }

  function _assertFp2Eq(uint256 a0, uint256 a1, uint256 b0, uint256 b1, string memory what) internal pure {
    assertEq(a0, b0, string.concat(what, " c0"));
    assertEq(a1, b1, string.concat(what, " c1"));
  }

  function _assertFp6Eq(uint256[6] memory a, uint256[6] memory b, string memory what) internal pure {
    for (uint256 i = 0; i < 6; i++) {
      assertEq(a[i], b[i], string.concat(what, " limb ", vm.toString(i)));
    }
  }

  function _assertFp12Eq(uint256[12] memory a, uint256[12] memory b, string memory what) internal pure {
    for (uint256 i = 0; i < 12; i++) {
      assertEq(a[i], b[i], string.concat(what, " limb ", vm.toString(i)));
    }
  }
}
