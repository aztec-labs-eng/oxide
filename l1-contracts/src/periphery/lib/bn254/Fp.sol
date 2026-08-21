// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @dev The base field modulus.
uint256 constant P = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47;
/// @dev The scalar field modulus, and the order of G1 and G2.
uint256 constant R = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001;

/// @dev The `0x05` modexp precompile call failed.
error ModExpFailed();
/// @dev The Frobenius power is unsupported: Fp6 takes 1, 2 or 3, and Fp12 also takes 6.
error UnsupportedFrobeniusPower();
/// @dev Zero has no inverse. A zero Fp2, Fp6 or Fp12 element reaches this through its zero norm.
error InverseOfZero();

/// @title The BN254 base field, Fp.
library Fp {
  /// @dev Invert `a` as `a^(P-2)` with the `0x05` precompile.
  function inv(uint256 a) internal view returns (uint256 result) {
    if (a == 0) revert InverseOfZero();
    uint256 p = P;
    bool ok;
    assembly ("memory-safe") {
      let ptr := mload(0x40)
      mstore(ptr, 0x20)
      mstore(add(ptr, 0x20), 0x20)
      mstore(add(ptr, 0x40), 0x20)
      mstore(add(ptr, 0x60), a)
      mstore(add(ptr, 0x80), sub(p, 2))
      mstore(add(ptr, 0xa0), p)
      ok := staticcall(gas(), 0x05, ptr, 0xc0, ptr, 0x20)
      result := mload(ptr)
    }
    if (!ok) revert ModExpFailed();
  }
}
