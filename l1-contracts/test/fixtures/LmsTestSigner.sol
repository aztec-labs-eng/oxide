// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {LmsSignatureLib} from "@core/lib/LmsSignatureLib.sol";

library LmsTestSigner {
  uint32 internal constant LEAF = 7;
  uint256 private constant P = 51;
  uint256 private constant HEIGHT = 20;

  function publicKey(uint256 _pk) internal pure returns (bytes memory) {
    (bytes16 id, bytes24 seed) = _secret(_pk);
    return abi.encodePacked(LmsSignatureLib.LMS_TYPE, LmsSignatureLib.LMOTS_TYPE, id, _root(id, seed));
  }

  function sign(uint256 _pk, bytes memory _message) internal pure returns (bytes memory) {
    (bytes16 id, bytes24 seed) = _secret(_pk);
    bytes24 c = bytes24(keccak256(abi.encode("lms-test-c", _pk, _message)));
    uint8[51] memory digits = _digits(id, c, _message);
    bytes memory y;
    for (uint256 i = 0; i < P; i++) {
      y = bytes.concat(y, _chain(id, uint16(i), 0, digits[i], _x(id, seed, uint16(i))));
    }
    bytes memory path = new bytes(HEIGHT * 24);
    return abi.encodePacked(id, LEAF, LmsSignatureLib.LMOTS_TYPE, c, y, LmsSignatureLib.LMS_TYPE, path);
  }

  function _secret(uint256 _pk) private pure returns (bytes16 id, bytes24 seed) {
    id = bytes16(keccak256(abi.encode("lms-test-id", _pk)));
    seed = bytes24(keccak256(abi.encode("lms-test-seed", _pk)));
  }

  function _h(bytes memory _data) private pure returns (bytes24) {
    return bytes24(sha256(_data));
  }

  function _x(bytes16 _id, bytes24 _seed, uint16 _i) private pure returns (bytes24) {
    return _h(abi.encodePacked(_id, LEAF, _i, uint8(0xff), _seed));
  }

  function _chain(bytes16 _id, uint16 _i, uint8 _from, uint8 _to, bytes24 _tmp) private pure returns (bytes24) {
    for (uint8 j = _from; j < _to; j++) {
      _tmp = _h(abi.encodePacked(_id, LEAF, _i, j, _tmp));
    }
    return _tmp;
  }

  function _digits(bytes16 _id, bytes24 _c, bytes memory _message) private pure returns (uint8[51] memory digits) {
    bytes24 q = _h(abi.encodePacked(_id, LEAF, uint16(0x8181), _c, _message));
    uint256 sum;
    for (uint256 i = 0; i < 48; i++) {
      uint8 b = uint8(q[i / 2]);
      digits[i] = i % 2 == 0 ? b >> 4 : b & 0x0f;
      sum += 15 - digits[i];
    }
    sum <<= 4;
    digits[48] = uint8((sum >> 12) & 0x0f);
    digits[49] = uint8((sum >> 8) & 0x0f);
    digits[50] = uint8((sum >> 4) & 0x0f);
  }

  function _root(bytes16 _id, bytes24 _seed) private pure returns (bytes24) {
    bytes memory ends;
    for (uint256 i = 0; i < P; i++) {
      ends = bytes.concat(ends, _chain(_id, uint16(i), 0, 15, _x(_id, _seed, uint16(i))));
    }
    bytes24 otsKey = _h(abi.encodePacked(_id, LEAF, uint16(0x8080), ends));
    uint32 node = uint32((1 << HEIGHT) + LEAF);
    bytes24 tmp = _h(abi.encodePacked(_id, node, uint16(0x8282), otsKey));
    for (uint256 level = 0; level < HEIGHT; level++) {
      uint32 parent = node >> 1;
      tmp = node & 1 == 1
        ? _h(abi.encodePacked(_id, parent, uint16(0x8383), bytes24(0), tmp))
        : _h(abi.encodePacked(_id, parent, uint16(0x8383), tmp, bytes24(0)));
      node = parent;
    }
    return tmp;
  }
}
