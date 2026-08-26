// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

uint256 constant P = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47;
uint256 constant R = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001;

error ModExpFailed();
error UnsupportedFrobeniusPower();
error InverseOfZero();
/// @dev An input is not a canonical scalar field element.
error NonCanonicalInput(uint256 value);

/// @dev Reject a value that is not the unique representative of its scalar field class.
function requireCanonicalFr(uint256 value) pure {
  if (value >= R) revert NonCanonicalInput(value);
}

library Fp {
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
