// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Fp, P} from "./Fp.sol";

/// @title Fp2 = Fp[u] / (u^2 + 1).
/// @dev An element c0 + c1*u is the pair (c0, c1). Values stay on the stack, because Solidity never frees memory,
/// so a buffer per intermediate costs more in memory expansion than the arithmetic it holds.
/// Fully copied from noble-curves _Field2
/// https://github.com/paulmillr/noble-curves/blob/d5b95e489a418b1deb7862755dda5ef0db342acb/src/abstract/tower.ts#L305
library Fp2 {
  function add(uint256 a0, uint256 a1, uint256 b0, uint256 b1) internal pure returns (uint256, uint256) {
    return (addmod(a0, b0, P), addmod(a1, b1, P));
  }

  /// @dev `unchecked` is safe because every limb comes out of `addmod` or `mulmod`, so it is below P.
  function sub(uint256 a0, uint256 a1, uint256 b0, uint256 b1) internal pure returns (uint256, uint256) {
    unchecked {
      return (addmod(a0, P - b0, P), addmod(a1, P - b1, P));
    }
  }

  function neg(uint256 a0, uint256 a1) internal pure returns (uint256, uint256) {
    unchecked {
      return (a0 == 0 ? 0 : P - a0, a1 == 0 ? 0 : P - a1);
    }
  }

  function mul(uint256 a0, uint256 a1, uint256 b0, uint256 b1) internal pure returns (uint256, uint256) {
    unchecked {
      uint256 t0 = mulmod(a0, b0, P);
      uint256 t1 = mulmod(a1, b1, P);
      uint256 cross = mulmod(addmod(a0, a1, P), addmod(b0, b1, P), P);
      return (addmod(t0, P - t1, P), addmod(cross, P - addmod(t0, t1, P), P));
    }
  }

  function sqr(uint256 a0, uint256 a1) internal pure returns (uint256, uint256) {
    unchecked {
      return (mulmod(addmod(a0, a1, P), addmod(a0, P - a1, P), P), mulmod(addmod(a0, a0, P), a1, P));
    }
  }

  /// @dev Multiply by the Fp scalar `k`.
  function mulByFp(uint256 a0, uint256 a1, uint256 k) internal pure returns (uint256, uint256) {
    return (mulmod(a0, k, P), mulmod(a1, k, P));
  }

  /// @dev Multiply by the nonresidue `xi = 9 + u`.
  function mulByNonresidue(uint256 a0, uint256 a1) internal pure returns (uint256, uint256) {
    unchecked {
      return (addmod(mulmod(9, a0, P), P - a1, P), addmod(a0, mulmod(9, a1, P), P));
    }
  }

  /// @dev The Fp2 Frobenius is conjugation, because `u^P = -u`.
  function frobenius(uint256 a0, uint256 a1) internal pure returns (uint256, uint256) {
    unchecked {
      return (a0, a1 == 0 ? 0 : P - a1);
    }
  }

  function inv(uint256 a0, uint256 a1) internal view returns (uint256, uint256) {
    uint256 factor = Fp.inv(addmod(mulmod(a0, a0, P), mulmod(a1, a1, P), P));
    unchecked {
      return (mulmod(a0, factor, P), mulmod(a1 == 0 ? 0 : P - a1, factor, P));
    }
  }
}
