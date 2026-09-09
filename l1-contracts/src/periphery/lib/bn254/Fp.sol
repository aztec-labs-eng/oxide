// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

uint256 constant P = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47;
uint256 constant R = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001;

error ModExpFailed();
error UnsupportedFrobeniusPower();
error InverseOfZero();
<<<<<<< HEAD
<<<<<<< HEAD
=======
/// @dev An input is not a canonical field element.
>>>>>>> 7f42251d (t)
=======
>>>>>>> e2d7aba2 (remove comments hash_to_curve)
error NonCanonicalInput(uint256 value);

function requireCanonicalFr(uint256 value) pure {
  if (value >= R) revert NonCanonicalInput(value);
}

<<<<<<< HEAD
<<<<<<< HEAD
=======
/// @dev Reject a value that is not the unique representative of its base field class.
=======
>>>>>>> e2d7aba2 (remove comments hash_to_curve)
function requireCanonicalFp(uint256 value) pure {
  if (value >= P) revert NonCanonicalInput(value);
}

/// @title The BN254 base field, Fp.
>>>>>>> 7f42251d (t)
library Fp {
  uint256 private constant SQRT_EXPONENT = 0x0c19139cb84c680a6e14116da060561765e05aa45a1c72a34f082305b61f3f52;

  function inv(uint256 a) internal view returns (uint256) {
    if (a == 0) revert InverseOfZero();
    unchecked {
      return pow(a, P - 2);
    }
  }

  function inv0(uint256 a) internal view returns (uint256) {
    return a == 0 ? 0 : inv(a);
  }

  function sqrt(uint256 a) internal view returns (uint256 root, bool isSquare) {
    root = pow(a, SQRT_EXPONENT);
    isSquare = mulmod(root, root, P) == a;
  }

  function pow(uint256 a, uint256 e) internal view returns (uint256 result) {
    uint256 p = P;
    bool ok;
    assembly ("memory-safe") {
      let ptr := mload(0x40)
      mstore(ptr, 0x20)
      mstore(add(ptr, 0x20), 0x20)
      mstore(add(ptr, 0x40), 0x20)
      mstore(add(ptr, 0x60), a)
      mstore(add(ptr, 0x80), e)
      mstore(add(ptr, 0xa0), p)
      ok := staticcall(gas(), 0x05, ptr, 0xc0, ptr, 0x20)
      result := mload(ptr)
    }
    if (!ok) revert ModExpFailed();
  }
}
