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
    uint32 lmsType;
    uint32 lmotsType;
    assembly ("memory-safe") {
      let word := mload(add(_publicKey, 0x20))
      lmsType := shr(224, word)
      lmotsType := and(shr(192, word), 0xffffffff)
      identifier := and(shl(64, word), shl(128, not(0)))
      root := and(mload(add(_publicKey, 0x38)), shl(64, not(0)))
    }
    require(
      lmsType == LMS_TYPE && lmotsType == LMOTS_TYPE, LmsSignatureLib__UnsupportedPublicKeyType(lmsType, lmotsType)
    );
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
    require(q < (1 << HEIGHT), LmsSignatureLib__LeafIndexOutOfRange(q));

    bytes32 id = bytes32(_identifier);
    uint256 digits = _messageDigits(id, q, _message, _signature);
    bytes32 otsKey = _otsPublicKey(id, q, digits, _signature);
    root = _leafToRoot(id, q, otsKey, _signature);
  }

  function _messageDigits(bytes32 _id, uint256 _q, bytes memory _message, bytes calldata _signature)
    private
    view
    returns (uint256 digits)
  {
    assembly ("memory-safe") {
      let messageLength := mload(_message)
      let buf := mload(0x40)
      let out := add(buf, add(46, messageLength))
      mstore(buf, or(_id, or(shl(96, _q), shl(80, 0x8181))))
      calldatacopy(add(buf, 22), add(_signature.offset, 8), N)
      mcopy(add(buf, 46), add(_message, 0x20), messageLength)
      if iszero(staticcall(gas(), 2, buf, add(46, messageLength), out, 0x20)) { revert(0, 0) }
      let hashWord := mload(out)
      let sum := 0
      for { let i := 0 } lt(i, 48) { i := add(i, 1) } {
        sum := add(sum, sub(15, and(shr(sub(252, mul(i, 4)), hashWord), 15)))
      }
      sum := shl(4, sum)
      mstore8(add(out, 24), shr(8, sum))
      mstore8(add(out, 25), sum)
      digits := mload(out)
    }
  }

  function _otsPublicKey(bytes32 _id, uint256 _q, uint256 _digits, bytes calldata _signature)
    private
    view
    returns (bytes32 otsKey)
  {
    assembly ("memory-safe") {
      let ok := 1
      let chain := mload(0x40)
      let kc := add(chain, 0x60)
      mstore(chain, or(_id, shl(96, _q)))
      mstore(kc, or(_id, or(shl(96, _q), shl(80, 0x8080))))
      let y := add(_signature.offset, Y_OFFSET)
      for { let i := 0 } lt(i, P) { i := add(i, 1) } {
        mstore8(add(chain, 21), i)
        calldatacopy(add(chain, 23), add(y, mul(i, N)), N)
        for { let j := and(shr(sub(252, mul(i, 4)), _digits), 15) } lt(j, 15) { j := add(j, 1) } {
          mstore8(add(chain, 22), j)
          ok := and(ok, staticcall(gas(), 2, chain, 47, add(chain, 23), 0x20))
        }
        mstore(add(kc, add(22, mul(i, N))), mload(add(chain, 23)))
      }
      ok := and(ok, staticcall(gas(), 2, kc, add(22, mul(P, N)), chain, 0x20))
      if iszero(ok) { revert(0, 0) }
      otsKey := mload(chain)
    }
  }

  function _leafToRoot(bytes32 _id, uint256 _q, bytes32 _otsKey, bytes calldata _signature)
    private
    view
    returns (bytes24 root)
  {
    assembly ("memory-safe") {
      let ok := 1
      let buf := mload(0x40)
      let node := or(shl(HEIGHT, 1), _q)
      mstore(buf, or(_id, or(shl(96, node), shl(80, 0x8282))))
      mstore(add(buf, 22), _otsKey)
      ok := and(ok, staticcall(gas(), 2, buf, 46, add(buf, 0x40), 0x20))
      let tmp := mload(add(buf, 0x40))
      let path := add(_signature.offset, PATH_OFFSET)
      for { let i := 0 } lt(i, HEIGHT) { i := add(i, 1) } {
        let sibling := calldataload(add(path, mul(i, N)))
        mstore(buf, or(_id, or(shl(96, shr(1, node)), shl(80, 0x8383))))
        switch and(node, 1)
        case 1 {
          mstore(add(buf, 22), sibling)
          mstore(add(buf, 46), tmp)
        }
        default {
          mstore(add(buf, 22), tmp)
          mstore(add(buf, 46), sibling)
        }
        ok := and(ok, staticcall(gas(), 2, buf, 70, add(buf, 0x40), 0x20))
        tmp := mload(add(buf, 0x40))
        node := shr(1, node)
      }
      if iszero(ok) { revert(0, 0) }
      root := and(tmp, shl(64, not(0)))
    }
  }
}
