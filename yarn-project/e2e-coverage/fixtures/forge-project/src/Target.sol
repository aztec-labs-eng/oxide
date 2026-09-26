// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

error Seven();

interface ITarget {
  function branch(uint256 x) external returns (uint256);
}

library ChainLib {
  function onlyOnMainnet(uint256 amount) internal view returns (uint256) {
    if (block.chainid != 1) {
      return amount;
    }
    uint256 doubled = amount * 2;
    return doubled + 1;
  }
}

contract Target is ITarget {
  uint256 public total;

  event Seen(uint256 value);

  modifier nonZero(uint256 x) {
    require(x != 0, "zero");
    _;
  }

  function branch(uint256 x) external returns (uint256) {
    if (x > 10) {
      total += x;
      emit Seen(x);
      return total;
    }
    total = 0;
    return 0;
  }

  function chained(uint256 amount) external returns (uint256) {
    total = ChainLib.onlyOnMainnet(amount);
    return total;
  }

  function guarded(uint256 x) external nonZero(x) returns (uint256) {
    require(x < 1000, "too big");
    require(
      x != 999,
      "not 999"
    );
    if (x == 7) revert Seven();
    total = x;
    return x;
  }

  function fail(uint256 code) external pure {
    if (code == 7) {
      revert("seven");
    }
    revert("other");
  }

  function idle(uint256 x) external {
    total = x * 5;
  }

  function peek() external view returns (uint256) {
    return total + 1;
  }

  function neverCalled(uint256 x) internal pure returns (uint256) {
    return x * 3 + 1;
  }

  function checkA(bytes32 digest, uint8 v, bytes32 r, bytes32 s) external {
    address signer = ecrecover(keccak256(abi.encodePacked("a", digest)), v, r, s);
    _assertKnown(signer);
  }

  function checkB(bytes32 digest, uint8 v, bytes32 r, bytes32 s) external {
    address signer = ecrecover(keccak256(abi.encodePacked("b", digest)), v, r, s);
    _assertKnown(signer);
  }

  function _assertKnown(address signer) internal {
    total += uint160(signer) % 7;
  }

  function tailA(uint256 x) external {
    total = x;
    _record(x);
  }

  function tailB(uint256 x) external {
    total = x + 2;
    _record(x);
  }

  function _record(uint256 x) internal {
    emit Seen(x);
  }
}
