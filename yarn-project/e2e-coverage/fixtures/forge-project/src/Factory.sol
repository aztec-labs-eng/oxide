// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {Target} from "./Target.sol";

contract Child {
  uint256 public seed;

  constructor(uint256 seed_) {
    if (seed_ == 0) {
      revert("zero seed");
    }
    seed = seed_;
  }

  function bump() external returns (uint256) {
    seed += 1;
    return seed;
  }
}

contract Broken {
  constructor() {
    revert("broken");
  }
}

contract Factory {
  event Made(address child);

  function make(uint256 seed) external returns (address) {
    Child child = new Child(seed);
    emit Made(address(child));
    return address(child);
  }

  function make2(uint256 seed, bytes32 salt) external returns (address) {
    Child child = new Child{salt: salt}(seed);
    return address(child);
  }

  function tryMake(uint256 seed) external returns (bool) {
    try new Child(seed) returns (Child) {
      return true;
    } catch {
      return false;
    }
  }

  function clone(address implementation) external returns (address instance) {
    assembly ("memory-safe") {
      mstore(0x00, or(shr(0xe8, shl(0x60, implementation)), 0x3d602d80600a3d3981f3363d3d373d3d3d363d73000000))
      mstore(0x20, or(shl(0x78, implementation), 0x5af43d82803e903d91602b57fd5bf3))
      instance := create(0, 0x09, 0x37)
    }
    require(instance != address(0), "clone failed");
  }

  function cloneWithArgs(address implementation, bytes memory args) external returns (address instance) {
    bytes memory code = abi.encodePacked(
      hex"61",
      uint16(args.length + 0x2d),
      hex"3d81600a3d39f3363d3d373d3d3d363d73",
      implementation,
      hex"5af43d82803e903d91602b57fd5bf3",
      args
    );
    assembly ("memory-safe") {
      instance := create(0, add(code, 0x20), mload(code))
    }
    require(instance != address(0), "clone failed");
  }

  function tryFail(Target target, uint256 code) external returns (bool) {
    try target.fail(code) {
      return true;
    } catch {
      return false;
    }
  }

  function makeAndBump(uint256 seed) external returns (uint256) {
    Child child = new Child(seed);
    return child.bump();
  }

  function cloneAndBump(address implementation) external returns (uint256) {
    return Child(this.clone(implementation)).bump();
  }

  function makeNestedAndBump(uint256 seed) external returns (uint256) {
    return Child(this.make(seed)).bump();
  }
}
