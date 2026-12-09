// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

library LmsSignatureLib {
  uint32 internal constant LMS_TYPE = 0x0000000d;
  uint32 internal constant LMOTS_TYPE = 0x00000007;
  uint256 internal constant HEIGHT = 20;
  uint256 internal constant PUBLIC_KEY_LENGTH = 48;
  uint256 internal constant SIGNATURE_LENGTH = 1740;

  uint256 private constant N = 24;
  uint256 private constant P = 51;
  uint256 private constant Y_OFFSET = 32;
  uint256 private constant LMS_TYPE_OFFSET = 1256;
  uint256 private constant PATH_OFFSET = 1260;
  uint16 private constant D_PBLC = 0x8080;
  uint16 private constant D_MESG = 0x8181;
  uint16 private constant D_LEAF = 0x8282;
  uint16 private constant D_INTR = 0x8383;

  error LmsSignatureLib__InvalidPublicKeyLength(uint256 length);
  error LmsSignatureLib__UnsupportedPublicKeyType(uint32 lmsType, uint32 lmotsType);
  error LmsSignatureLib__InvalidSignatureLength(uint256 length);
  error LmsSignatureLib__UnsupportedSignatureType(uint32 lmsType, uint32 lmotsType);
  error LmsSignatureLib__LeafIndexOutOfRange(uint32 leafIndex);

  function verify(bytes memory _publicKey, bytes memory _message, bytes calldata _signature)
    internal
    view
    returns (bool)
  {
    (bytes16 identifier, bytes24 root) = parsePublicKey(_publicKey);
    return computeRoot(identifier, _message, _signature) == root;
  }

  function parsePublicKey(bytes memory _publicKey) internal pure returns (bytes16 identifier, bytes24 root) {
    require(_publicKey.length == PUBLIC_KEY_LENGTH, LmsSignatureLib__InvalidPublicKeyLength(_publicKey.length));
    uint32 lmsType = uint32(_readBytes(_publicKey, 0, 4) >> 224);
    uint32 lmotsType = uint32(_readBytes(_publicKey, 4, 4) >> 224);
    require(
      lmsType == LMS_TYPE && lmotsType == LMOTS_TYPE, LmsSignatureLib__UnsupportedPublicKeyType(lmsType, lmotsType)
    );
    identifier = bytes16(bytes32(_readBytes(_publicKey, 8, 16)));
    root = bytes24(bytes32(_readBytes(_publicKey, 24, N)));
  }

  function leafIndex(bytes calldata _signature) internal pure returns (uint32) {
    require(_signature.length == SIGNATURE_LENGTH, LmsSignatureLib__InvalidSignatureLength(_signature.length));
    return uint32(bytes4(_signature[0:4]));
  }

  function computeRoot(bytes16 _identifier, bytes memory _message, bytes calldata _signature)
    internal
    view
    returns (bytes24 root)
  {
    uint32 q = leafIndex(_signature);
    uint32 sigLmotsType = uint32(bytes4(_signature[4:8]));
    uint32 sigLmsType = uint32(bytes4(_signature[LMS_TYPE_OFFSET:LMS_TYPE_OFFSET + 4]));
    require(
      sigLmsType == LMS_TYPE && sigLmotsType == LMOTS_TYPE,
      LmsSignatureLib__UnsupportedSignatureType(sigLmsType, sigLmotsType)
    );
    require(q < 2 ** HEIGHT, LmsSignatureLib__LeafIndexOutOfRange(q));

    uint256[P] memory digits = _messageDigits(_identifier, q, _message, bytes24(_signature[8:32]));
    bytes24 otsKey = _otsPublicKey(_identifier, q, digits, _signature);
    root = _leafToRoot(_identifier, q, otsKey, _signature);
  }

  function _messageDigits(bytes16 _identifier, uint32 _q, bytes memory _message, bytes24 _c)
    private
    pure
    returns (uint256[P] memory digits)
  {
    uint256 messageHash = uint256(sha256(abi.encodePacked(_identifier, _q, D_MESG, _c, _message)));
    uint256 sum;
    unchecked {
      for (uint256 i = 0; i < 2 * N; i++) {
        digits[i] = (messageHash >> (252 - 4 * i)) & 0xf;
        sum += 15 - digits[i];
      }
    }
    uint256 checksum = sum << 4;
    digits[48] = (checksum >> 12) & 0xf;
    digits[49] = (checksum >> 8) & 0xf;
    digits[50] = (checksum >> 4) & 0xf;
  }

  function _otsPublicKey(bytes16 _identifier, uint32 _q, uint256[P] memory _digits, bytes calldata _signature)
    private
    view
    returns (bytes24 otsKey)
  {
    assembly ("memory-safe") {
      let step := mload(0x40)
      let ends := add(step, 64)
      mstore(step, _identifier)
      mstore(add(step, 16), shl(224, _q))
      mstore(ends, _identifier)
      mstore(add(ends, 16), shl(224, _q))
      mstore8(add(ends, 20), 0x80)
      mstore8(add(ends, 21), 0x80)
      for { let i := 0 } lt(i, P) { i := add(i, 1) } {
        mstore8(add(step, 20), shr(8, i))
        mstore8(add(step, 21), i)
        calldatacopy(add(step, 23), add(_signature.offset, add(Y_OFFSET, mul(N, i))), N)
        for { let j := mload(add(_digits, mul(32, i))) } lt(j, 15) { j := add(j, 1) } {
          mstore8(add(step, 22), j)
          if iszero(staticcall(gas(), 0x02, step, 47, add(step, 23), 32)) { revert(0, 0) }
        }
        mstore(add(ends, add(22, mul(N, i))), mload(add(step, 23)))
      }
      if iszero(staticcall(gas(), 0x02, ends, add(22, mul(P, N)), step, 32)) { revert(0, 0) }
      otsKey := and(mload(step), shl(64, not(0)))
    }
  }

  function _leafToRoot(bytes16 _identifier, uint32 _q, bytes24 _otsKey, bytes calldata _signature)
    private
    pure
    returns (bytes24 node)
  {
    uint256 r = 2 ** HEIGHT + _q;
    node = bytes24(sha256(abi.encodePacked(_identifier, uint32(r), D_LEAF, _otsKey)));
    unchecked {
      for (uint256 level = 0; level < HEIGHT; level++) {
        bytes24 sibling = bytes24(_signature[PATH_OFFSET + N * level:PATH_OFFSET + N * (level + 1)]);
        node = r % 2 == 1
          ? bytes24(sha256(abi.encodePacked(_identifier, uint32(r / 2), D_INTR, sibling, node)))
          : bytes24(sha256(abi.encodePacked(_identifier, uint32(r / 2), D_INTR, node, sibling)));
        r /= 2;
      }
    }
  }

  function _readBytes(bytes memory _data, uint256 _start, uint256 _length) private pure returns (uint256 value) {
    for (uint256 i = 0; i < _length; i++) {
      value |= uint256(uint8(_data[_start + i])) << (8 * (31 - i));
    }
  }
}
