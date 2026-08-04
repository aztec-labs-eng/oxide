// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {RLPReader} from "@periphery/lib/RLPReader.sol";
import {RLPWriter} from "@periphery/lib/RLPWriter.sol";
import {UnexpectedString, ListIndexOutOfBounds} from "@periphery/lib/RLPErrors.sol";

/// @dev External wrapper so `vm.expectRevert` can observe reverts from the internal library call.
contract RLPReaderHarness {
  function readListItem(bytes memory _in, uint256 _index) external pure returns (RLPReader.RLPItem memory) {
    return RLPReader.readListItem(RLPReader.toRLPItem(_in), _index);
  }
}

/// @dev Exercises the fork-added `RLPReader.readListItem`: agreement with `readList` on lists it can
///      materialize, correct lazy indexing past `MAX_LIST_LENGTH`, and the failure modes.
contract RLPReaderTest is Test {
  RLPReaderHarness internal harness = new RLPReaderHarness();

  function _encodeItems(uint256 _count) internal pure returns (bytes[] memory items_) {
    items_ = new bytes[](_count);
    for (uint256 i = 0; i < _count; i++) {
      items_[i] = RLPWriter.writeBytes(abi.encodePacked(uint8(i), uint8(0xAA)));
    }
  }

  function test_readListItem_matchesReadList() public pure {
    bytes[] memory items = new bytes[](5);
    items[0] = RLPWriter.writeBytes(hex"7f"); // single byte below 0x80
    items[1] = RLPWriter.writeBytes(hex""); // empty string
    items[2] = RLPWriter.writeBytes(hex"deadbeef"); // short string
    items[3] = RLPWriter.writeUint(type(uint256).max); // 33-byte encoded string
    bytes[] memory nested = new bytes[](2);
    nested[0] = RLPWriter.writeBytes(hex"01");
    nested[1] = RLPWriter.writeBytes(hex"02");
    items[4] = RLPWriter.writeList(nested); // nested list

    bytes memory encoded = RLPWriter.writeList(items);
    RLPReader.RLPItem memory list = RLPReader.toRLPItem(encoded);
    RLPReader.RLPItem[] memory eager = RLPReader.readList(list);

    assertEq(eager.length, items.length);
    for (uint256 i = 0; i < items.length; i++) {
      bytes memory lazy = RLPReader.readRawBytes(RLPReader.readListItem(list, i));
      assertEq(lazy, RLPReader.readRawBytes(eager[i]));
      assertEq(lazy, items[i]);
    }
  }

  function test_readListItem_pastMaxListLength() public pure {
    uint256 count = RLPReader.MAX_LIST_LENGTH + 8;
    bytes memory encoded = RLPWriter.writeList(_encodeItems(count));
    RLPReader.RLPItem memory list = RLPReader.toRLPItem(encoded);

    for (uint256 i = 0; i < count; i++) {
      bytes memory value = RLPReader.readBytes(RLPReader.readListItem(list, i));
      assertEq(value, abi.encodePacked(uint8(i), uint8(0xAA)));
    }
  }

  function test_readListItem_indexOutOfBounds() public {
    bytes memory encoded = RLPWriter.writeList(_encodeItems(3));
    vm.expectRevert(ListIndexOutOfBounds.selector);
    harness.readListItem(encoded, 3);
  }

  function test_readListItem_emptyList() public {
    vm.expectRevert(ListIndexOutOfBounds.selector);
    harness.readListItem(hex"c0", 0);
  }

  function test_readListItem_revertsOnString() public {
    vm.expectRevert(UnexpectedString.selector);
    harness.readListItem(RLPWriter.writeBytes(hex"deadbeef"), 0);
  }

  function testFuzz_readListItem_matchesReadList(bytes[] memory _values, uint256 _index) public pure {
    vm.assume(_values.length > 0 && _values.length <= RLPReader.MAX_LIST_LENGTH);
    _index = _index % _values.length;

    bytes[] memory items = new bytes[](_values.length);
    for (uint256 i = 0; i < _values.length; i++) {
      items[i] = RLPWriter.writeBytes(_values[i]);
    }
    RLPReader.RLPItem memory list = RLPReader.toRLPItem(RLPWriter.writeList(items));

    RLPReader.RLPItem[] memory eager = RLPReader.readList(list);
    assertEq(RLPReader.readRawBytes(RLPReader.readListItem(list, _index)), RLPReader.readRawBytes(eager[_index]));
  }
}
