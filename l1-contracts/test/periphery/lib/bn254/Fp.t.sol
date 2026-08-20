// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {Fp, InverseOfZero, ModExpFailed, P, R} from "@periphery/lib/bn254/Fp.sol";

/// @dev Exposes the internal library externally, so `expectRevert` sees a call frame to unwind.
contract FpHarness {
  function inv(uint256 a) external view returns (uint256) {
    return Fp.inv(a);
  }
}

/// @notice Property tests for the BN254 base field.
contract FpTest is Test {
  FpHarness private harness;

  function setUp() public {
    harness = new FpHarness();
  }

  function testFuzz_invIsTheMultiplicativeInverse(uint256 raw) public view {
    uint256 a = raw % P;
    vm.assume(a != 0);
    assertEq(mulmod(a, Fp.inv(a), P), 1, "a * inv(a)");
  }

  function testFuzz_invIsAnInvolution(uint256 raw) public view {
    uint256 a = raw % P;
    vm.assume(a != 0);
    assertEq(Fp.inv(Fp.inv(a)), a, "inv(inv(a))");
  }

  function test_invOfOneIsOne() public view {
    assertEq(Fp.inv(1), 1);
  }

  /// @dev Matches noble, which throws `invert: expected non-zero number` rather than answering with zero.
  function test_invOfZeroReverts() public {
    vm.expectRevert(InverseOfZero.selector);
    harness.inv(0);
  }

  function test_scalarFieldIsSmallerThanTheBaseField() public pure {
    assertLt(R, P, "R < P");
  }

  function test_invRevertsWhenTheModexpPrecompileFails() public {
    vm.mockCallRevert(address(0x05), bytes(""), bytes(""));
    vm.expectRevert(ModExpFailed.selector);
    harness.inv(2);
  }
}
