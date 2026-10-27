// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {Math} from "@oz/utils/math/Math.sol";

contract CheckedOperators {
  function add(uint256 _a, uint256 _b) external pure returns (uint256) {
    return _a + _b;
  }

  function sub(uint256 _a, uint256 _b) external pure returns (uint256) {
    return _a - _b;
  }

  function mul(uint256 _a, uint256 _b) external pure returns (uint256) {
    return _a * _b;
  }

  function div(uint256 _a, uint256 _b) external pure returns (uint256) {
    return _a / _b;
  }

  function mulDiv(uint256 _x, uint256 _y, uint256 _d) external pure returns (uint256) {
    return Math.mulDiv(_x, _y, _d);
  }
}

contract OperatorTableHalmosTest is Test {
  CheckedOperators internal ops;

  function setUp() public {
    ops = new CheckedOperators();
  }

  function _result(bool _ok, bytes memory _out) internal pure returns (uint256) {
    return _ok ? abi.decode(_out, (uint256)) : 0;
  }

  function check_row_addRevertsExactlyOnOverflow(uint256 _a, uint256 _b) public view {
    (bool ok, bytes memory out) = address(ops).staticcall(abi.encodeCall(ops.add, (_a, _b)));
    uint256 sum;
    unchecked {
      sum = _a + _b;
    }
    assert(ok == (sum >= _a));
    assert(!ok || _result(ok, out) == sum);
  }

  function check_row_subRevertsExactlyBelowZero(uint256 _a, uint256 _b) public view {
    (bool ok, bytes memory out) = address(ops).staticcall(abi.encodeCall(ops.sub, (_a, _b)));
    uint256 difference;
    unchecked {
      difference = _a - _b;
    }
    assert(ok == (_a >= _b));
    assert(!ok || _result(ok, out) == difference);
  }

  function check_row_mulRevertsExactlyOnOverflow(uint256 _a, uint256 _b) public view {
    (bool ok, bytes memory out) = address(ops).staticcall(abi.encodeCall(ops.mul, (_a, _b)));
    uint256 product;
    unchecked {
      product = _a * _b;
    }
    bool fits = _a == 0 || product / _a == _b;
    assert(ok == fits);
    assert(!ok || _result(ok, out) == product);
  }

  function check_row_divRevertsExactlyOnZero(uint256 _a, uint256 _b) public view {
    (bool ok,) = address(ops).staticcall(abi.encodeCall(ops.div, (_a, _b)));
    assert(ok == (_b != 0));
  }

  function check_row_mulDivOfHalfWidthOperandsRevertsExactlyOnZero(uint128 _x, uint128 _y, uint256 _d) public view {
    uint256 mm;
    assembly {
      mm := mulmod(_x, _y, not(0))
    }
    vm.assume(mm == uint256(_x) * uint256(_y));
    (bool ok,) = address(ops).staticcall(abi.encodeCall(ops.mulDiv, (_x, _y, _d)));
    assert(ok == (_d != 0));
  }
}
