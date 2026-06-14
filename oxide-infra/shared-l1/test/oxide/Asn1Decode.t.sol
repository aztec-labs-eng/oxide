// SPDX-License-Identifier: MIT
pragma solidity ^0.8.15;

import {Test} from "forge-std/Test.sol";

import {Asn1Decode, Asn1Ptr} from "@oxide/lib/Asn1Decode.sol";

/// Regression coverage for the vendored Asn1Decode `uint384At` short-integer handling.
///
/// An ECDSA-P384 r/s is returned as `(uint128 hi, uint256 lo)`, where `abi.encodePacked(hi, lo)` is
/// the 48-byte big-endian field element. When a component's true value has a top byte of `0x00`
/// (~1/256 per component), its DER magnitude is shorter than 48 bytes and must still land
/// right-aligned into the 48-byte element. The implied leading zero has to stay in the high half;
/// misplacing it corrupts the value and makes the downstream ECDSA verify reject an otherwise-valid
/// AWS Nitro leaf certificate.
contract Asn1DecodeUint384AtTest is Test {
  using Asn1Decode for bytes;

  // `s` lifted from a real AWS Nitro enclave leaf cert; its value has a 0x00 top byte, so the DER
  // magnitude is 47 bytes (the failing case).
  function test_uint384At_shortTopZeroByteRightAligns() public pure {
    bytes memory der =
      hex"023000ab018ef9cfb87f70149b9bde3148afe8f479d0d0498bede6f7b84255c8383dccc68c9014959b0c198165360c6a626a";
    (uint128 hi, uint256 lo) = der.uint384At(der.root());
    assertEq(
      abi.encodePacked(hi, lo),
      hex"00ab018ef9cfb87f70149b9bde3148afe8f479d0d0498bede6f7b84255c8383dccc68c9014959b0c198165360c6a626a"
    );
  }

  // `r` from the same cert: full 48-byte value (high bit set, so DER carries a 0x00 sign byte).
  // Confirms the fix leaves full-width values unchanged.
  function test_uint384At_fullWidthValueUnchanged() public pure {
    bytes memory der =
      hex"023100f86b8b0558a6862f8e6453a7da9753490e0aa438a82a3e4f01e6f9fb478d467b69f84ddf5504cdda90f2347c9782438e";
    (uint128 hi, uint256 lo) = der.uint384At(der.root());
    assertEq(
      abi.encodePacked(hi, lo),
      hex"f86b8b0558a6862f8e6453a7da9753490e0aa438a82a3e4f01e6f9fb478d467b69f84ddf5504cdda90f2347c9782438e"
    );
  }
}
