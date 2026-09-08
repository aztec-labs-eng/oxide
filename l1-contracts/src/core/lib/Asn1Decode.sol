// SPDX-License-Identifier: MIT

// Copyright (c) 2019 Jonah Groendal

// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:

// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.

// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

pragma solidity ^0.8.15;

// Adapted from https://github.com/JonahGroendal/asn1-decode, by way of nitro-validator's copy at
// lib/nitro-validator/src/Asn1Decode.sol. It is vendored so that `CertManager` compiles against this `uint384At`,
// which right-aligns a DER INTEGER shorter than 48 bytes instead of reading a fixed 16-byte high half. Around one
// P-384 signature component in 256 has a leading zero byte and is short; nitro-validator's copy shifts those and
// rejects the certificate.

import {LibBytes} from "@nitro-validator/LibBytes.sol";

/// @notice Position of one node in a DER blob: header index, content index and content length, packed as three
///         uint80s inside a uint256.
type Asn1Ptr is uint256;

/// @title LibAsn1Ptr
/// @notice Accessors for the packed fields of an `Asn1Ptr`.
library LibAsn1Ptr {
  using LibAsn1Ptr for Asn1Ptr;

  /// @notice Index of the node's first header byte, the DER tag.
  /// @param self The pointer.
  /// @return Byte index into the DER blob.
  function header(Asn1Ptr self) internal pure returns (uint256) {
    return uint80(Asn1Ptr.unwrap(self));
  }

  /// @notice Index of the node's first content byte.
  /// @param self The pointer.
  /// @return Byte index into the DER blob.
  function content(Asn1Ptr self) internal pure returns (uint256) {
    return uint80(Asn1Ptr.unwrap(self) >> 80);
  }

  /// @notice Length of the node's content.
  /// @param self The pointer.
  /// @return Length in bytes.
  function length(Asn1Ptr self) internal pure returns (uint256) {
    return uint80(Asn1Ptr.unwrap(self) >> 160);
  }

  /// @notice Length of the node including its header.
  /// @param self The pointer.
  /// @return Length in bytes.
  function totalLength(Asn1Ptr self) internal pure returns (uint256) {
    return self.length() + self.content() - self.header();
  }

  /// @notice Pack the three fields into a pointer.
  /// @param _header Index of the header byte.
  /// @param _content Index of the first content byte.
  /// @param _length Content length.
  /// @return The packed pointer.
  function toAsn1Ptr(uint256 _header, uint256 _content, uint256 _length) internal pure returns (Asn1Ptr) {
    return Asn1Ptr.wrap(_header | _content << 80 | _length << 160);
  }
}

/// @title Asn1Decode
/// @notice Walks a DER-encoded ASN.1 structure and reads values out of it, without copying the blob.
library Asn1Decode {
  using LibAsn1Ptr for Asn1Ptr;
  using LibBytes for bytes;

  /// @notice Point at the outermost node. Where every traversal starts.
  /// @param der The DER blob.
  /// @return Pointer to the root node.
  function root(bytes memory der) internal pure returns (Asn1Ptr) {
    return readNodeLength(der, 0);
  }

  /// @notice Point at the node that begins inside this node's content, for content that is itself DER.
  /// @param der The DER blob.
  /// @param ptr Pointer to the current node.
  /// @return Pointer to the wrapped node.
  function rootOf(bytes memory der, Asn1Ptr ptr) internal pure returns (Asn1Ptr) {
    return readNodeLength(der, ptr.content());
  }

  /// @notice Point at the node that follows this one.
  /// @param der The DER blob.
  /// @param ptr Pointer to the current node.
  /// @return Pointer to the next sibling.
  function nextSiblingOf(bytes memory der, Asn1Ptr ptr) internal pure returns (Asn1Ptr) {
    return readNodeLength(der, ptr.content() + ptr.length());
  }

  /// @notice Point at the first node inside this one. Requires a constructed node, i.e. tag bit 0x20 set.
  /// @param der The DER blob.
  /// @param ptr Pointer to the current node.
  /// @return Pointer to the first child.
  function firstChildOf(bytes memory der, Asn1Ptr ptr) internal pure returns (Asn1Ptr) {
    require(der[ptr.header()] & 0x20 == 0x20, "Not a constructed type");
    return readNodeLength(der, ptr.content());
  }

  /// @notice Point at a BIT STRING's bits, past the leading unused-bits byte.
  /// @dev Only a bit string padded with zero unused bits maps onto whole bytes, so anything else is rejected.
  /// @param der The DER blob.
  /// @param ptr Pointer to the BIT STRING node (tag 0x03).
  /// @return Pointer covering the bits alone.
  function bitstring(bytes memory der, Asn1Ptr ptr) internal pure returns (Asn1Ptr) {
    require(der[ptr.header()] == 0x03, "Not type BIT STRING");
    require(der[ptr.content()] == 0x00, "Non-0-padded BIT STRING");
    return LibAsn1Ptr.toAsn1Ptr(ptr.header(), ptr.content() + 1, ptr.length() - 1);
  }

  /// @notice Read a BIT STRING of at most 32 bytes as an integer.
  /// @param der The DER blob.
  /// @param ptr Pointer to the BIT STRING node (tag 0x03).
  /// @return The bits, right-aligned.
  function bitstringUintAt(bytes memory der, Asn1Ptr ptr) internal pure returns (uint256) {
    require(der[ptr.header()] == 0x03, "Not type BIT STRING");
    uint256 len = ptr.length() - 1;
    return uint256(readBytesN(der, ptr.content() + 1, len) >> ((32 - len) * 8));
  }

  /// @notice Point at the DER node wrapped inside an OCTET STRING.
  /// @param der The DER blob.
  /// @param ptr Pointer to the OCTET STRING node (tag 0x04).
  /// @return Pointer to the node it wraps.
  function octetString(bytes memory der, Asn1Ptr ptr) internal pure returns (Asn1Ptr) {
    require(der[ptr.header()] == 0x04, "Not type OCTET STRING");
    return readNodeLength(der, ptr.content());
  }

  /// @notice Read an INTEGER of at most 32 bytes.
  /// @dev Rejects negatives: a set top bit in the first content byte is DER's sign bit.
  /// @param der The DER blob.
  /// @param ptr Pointer to the INTEGER node (tag 0x02).
  /// @return The value.
  function uintAt(bytes memory der, Asn1Ptr ptr) internal pure returns (uint256) {
    require(der[ptr.header()] == 0x02, "Not type INTEGER");
    require(der[ptr.content()] & 0x80 == 0, "Not positive");
    uint256 len = ptr.length();
    return uint256(readBytesN(der, ptr.content(), len) >> (32 - len) * 8);
  }

  /**
   * @notice Read an INTEGER of at most 384 bits as a 48-byte field element split into a high and a low half.
   * @dev DER stores the magnitude with no leading zeros beyond the one that keeps it positive, so an INTEGER may
   *      be shorter than 48 bytes. Splitting at 32 bytes from the end keeps those implied leading zeros in `hi`;
   *      reading a fixed 16 bytes into `hi` instead would shift the whole value.
   * @param der The DER blob.
   * @param ptr Pointer to the INTEGER node (tag 0x02).
   * @return High 16 bytes of the 48-byte value.
   * @return Low 32 bytes of the 48-byte value.
   */
  function uint384At(bytes memory der, Asn1Ptr ptr) internal pure returns (uint128, uint256) {
    require(der[ptr.header()] == 0x02, "Not type INTEGER");
    require(der[ptr.content()] & 0x80 == 0, "Not positive");
    uint256 valueLength = ptr.length();
    uint256 start = ptr.content();
    if (der[start] == 0) {
      start++;
      valueLength--;
    }
    require(valueLength <= 48, "INTEGER exceeds 384 bits");
    uint256 loLen = valueLength < 32 ? valueLength : 32;
    uint256 hiLen = valueLength - loLen;
    uint128 hi = hiLen == 0 ? 0 : uint128(uint256(readBytesN(der, start, hiLen) >> ((32 - hiLen) * 8)));
    uint256 lo = uint256(readBytesN(der, start + hiLen, loLen) >> ((32 - loLen) * 8));
    return (hi, lo);
  }

  /// @notice Read a UTCTime (tag 0x17, `YYMMDDhhmmssZ`) or GeneralizedTime (tag 0x18, `YYYYMMDDhhmmssZ`).
  /// @dev Only the UTC form is accepted. A two-digit year below 50 means 20xx, otherwise 19xx.
  /// @param der The DER blob.
  /// @param ptr Pointer to the time node.
  /// @return Seconds since 1970-01-01.
  function timestampAt(bytes memory der, Asn1Ptr ptr) internal pure returns (uint256) {
    uint8 _type = uint8(der[ptr.header()]);
    uint256 offset = ptr.content();
    uint256 length = ptr.length();

    require((_type == 0x17 && length == 13) || (_type == 0x18 && length == 15), "Invalid TIMESTAMP");
    require(der[offset + length - 1] == 0x5A, "TIMESTAMP must be UTC"); // 0x5A == 'Z'
    for (uint256 i = 0; i < length - 1; i++) {
      uint8 v = uint8(der[offset + i]);
      require(48 <= v && v <= 57, "Invalid character in TIMESTAMP");
    }

    uint16 _years;
    if (length == 13) {
      _years = (uint8(der[offset]) - 48 < 5) ? 2000 : 1900;
    } else {
      _years = (uint8(der[offset]) - 48) * 1000 + (uint8(der[offset + 1]) - 48) * 100;
      offset += 2;
    }
    _years += (uint8(der[offset]) - 48) * 10 + uint8(der[offset + 1]) - 48;
    uint8 _months = (uint8(der[offset + 2]) - 48) * 10 + uint8(der[offset + 3]) - 48;
    uint8 _days = (uint8(der[offset + 4]) - 48) * 10 + uint8(der[offset + 5]) - 48;
    uint8 _hours = (uint8(der[offset + 6]) - 48) * 10 + uint8(der[offset + 7]) - 48;
    uint8 _mins = (uint8(der[offset + 8]) - 48) * 10 + uint8(der[offset + 9]) - 48;
    uint8 _secs = (uint8(der[offset + 10]) - 48) * 10 + uint8(der[offset + 11]) - 48;

    return timestampFromDateTime(_years, _months, _days, _hours, _mins, _secs);
  }

  /// @dev Reads the tag and length at `ix` and returns the node they describe. Handles DER's long-form length,
  ///      where the byte after the tag has its top bit set and its low bits give the length's own byte count.
  ///      Multi-byte tags are not supported.
  /// @param der The DER blob.
  /// @param ix Index of the node's tag byte.
  /// @return The node's pointer.
  function readNodeLength(bytes memory der, uint256 ix) private pure returns (Asn1Ptr) {
    require(der[ix] & 0x1f != 0x1f, "ASN.1 tags longer than 1-byte are not supported");
    uint256 length;
    uint256 ixFirstContentByte;
    if ((der[ix + 1] & 0x80) == 0) {
      length = uint8(der[ix + 1]);
      ixFirstContentByte = ix + 2;
    } else {
      uint8 lengthbytesLength = uint8(der[ix + 1] & 0x7F);
      if (lengthbytesLength == 1) {
        length = uint8(der[ix + 2]);
      } else if (lengthbytesLength == 2) {
        length = der.readUint16(ix + 2);
      } else {
        length = uint256(readBytesN(der, ix + 2, lengthbytesLength) >> (32 - lengthbytesLength) * 8);
        require(length <= 2 ** 64 - 1); // bound to max uint64 to be safe
      }
      ixFirstContentByte = ix + 2 + lengthbytesLength;
    }
    return LibAsn1Ptr.toAsn1Ptr(ix, ixFirstContentByte, length);
  }

  /// @dev Reads `len` bytes as a left-aligned `bytes32`.
  /// @param self The blob.
  /// @param idx First byte to read.
  /// @param len Number of bytes, at most 32.
  /// @return ret The bytes, in the high end of the word.
  function readBytesN(bytes memory self, uint256 idx, uint256 len) private pure returns (bytes32 ret) {
    require(len <= 32);
    require(idx + len <= self.length);
    assembly {
      let mask := not(sub(exp(256, sub(32, len)), 1))
      ret := and(mload(add(add(self, 32), idx)), mask)
    }
  }

  /// @dev Converts a calendar date and time to a Unix timestamp using the Julian day number formula from
  ///      https://aa.usno.navy.mil/faq/JD_formula, offset by 2440588 so that 1970-01-01 is day zero.
  /// @param year Year, 1970 or later.
  /// @param month Month, 1 to 12.
  /// @param day Day of month, 1 to 31.
  /// @param hour Hour, 0 to 23.
  /// @param minute Minute, 0 to 59.
  /// @param second Second, 0 to 59.
  /// @return Seconds since 1970-01-01.
  function timestampFromDateTime(
    uint256 year,
    uint256 month,
    uint256 day,
    uint256 hour,
    uint256 minute,
    uint256 second
  ) private pure returns (uint256) {
    require(year >= 1970);
    require(1 <= month && month <= 12);
    require(1 <= day && day <= 31);
    require(hour <= 23);
    require(minute <= 59);
    require(second <= 59);

    int256 _year = int256(year);
    int256 _month = int256(month);
    int256 _day = int256(day);

    int256 _days =
      _day - 32_075 + 1461 * (_year + 4800 + (_month - 14) / 12) / 4 + 367 * (_month - 2 - (_month - 14) / 12 * 12) / 12
      - 3 * ((_year + 4900 + (_month - 14) / 12) / 100) / 4 - 2_440_588;

    return ((uint256(_days) * 24 + hour) * 60 + minute) * 60 + second;
  }
}
