// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Fp, P} from "./Fp.sol";

library Fp2 {
  function add(uint256 a0, uint256 a1, uint256 b0, uint256 b1) internal pure returns (uint256, uint256) {
    return (addmod(a0, b0, P), addmod(a1, b1, P));
  }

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

  function mulByFp(uint256 a0, uint256 a1, uint256 k) internal pure returns (uint256, uint256) {
    return (mulmod(a0, k, P), mulmod(a1, k, P));
  }

  function mulByNonresidue(uint256 a0, uint256 a1) internal pure returns (uint256, uint256) {
    unchecked {
      return (addmod(mulmod(9, a0, P), P - a1, P), addmod(a0, mulmod(9, a1, P), P));
    }
  }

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
