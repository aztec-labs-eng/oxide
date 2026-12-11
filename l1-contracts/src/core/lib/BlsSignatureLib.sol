// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Errors} from "@core/lib/Errors.sol";

library BlsSignatureLib {
  uint256 internal constant PUB_KEY_LENGTH = 192;
  uint256 internal constant SIG_LENGTH = 96;
  uint256 internal constant TEE_SIGNATURE_LENGTH = PUB_KEY_LENGTH + SIG_LENGTH;

  bytes internal constant DST = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";

  uint256 private constant MODEXP = 0x05;
  uint256 private constant G1ADD = 0x0b;
  uint256 private constant G2MSM = 0x0e;
  uint256 private constant PAIRING = 0x0f;
  uint256 private constant MAP_FP_TO_G1 = 0x10;

  uint256 private constant PAIRING_GAS = 102_900;
  uint256 private constant G2MSM_GAS = 22_500;
  uint256 private constant P_HI = 0x1a0111ea397fe69a4b1ba7b6434bacd7;
  uint256 private constant P_LO = 0x64774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab;

  uint256 private constant NEG_G2_X0_HI = 0x024aa2b2f08f0a91260805272dc51051;
  uint256 private constant NEG_G2_X0_LO = 0xc6e47ad4fa403b02b4510b647ae3d1770bac0326a805bbefd48056c8c121bdb8;
  uint256 private constant NEG_G2_X1_HI = 0x13e02b6052719f607dacd3a088274f65;
  uint256 private constant NEG_G2_X1_LO = 0x596bd0d09920b61ab5da61bbdc7f5049334cf11213945d57e5ac7d055d042b7e;
  uint256 private constant NEG_G2_Y0_HI = 0x0d1b3cc2c7027888be51d9ef691d77bc;
  uint256 private constant NEG_G2_Y0_LO = 0xb679afda66c73f17f9ee3837a55024f78c71363275a75d75d86bab79f74782aa;
  uint256 private constant NEG_G2_Y1_HI = 0x13fa4d4a0ad8b1ce186ed5061789213d;
  uint256 private constant NEG_G2_Y1_LO = 0x993923066dddaf1040bc3ff59f825c78df74f2d75467e25e0f55f8a00fa030ed;

  function teeAddress(bytes memory _pubKey) internal pure returns (address tee) {
    tee = address(uint160(uint256(keccak256(_pubKey))));
    require(tee != address(0), Errors.TEERegistration__ZeroTEE());
  }

  function recoverSigner(bytes32 _digest, bytes calldata _teeSignature) internal view returns (address) {
    require(_teeSignature.length == TEE_SIGNATURE_LENGTH, Errors.BlsSignature__InvalidLength());
    bytes calldata pubKey = _teeSignature[:PUB_KEY_LENGTH];
    bytes calldata sig = _teeSignature[PUB_KEY_LENGTH:];
    require(verify(_digest, pubKey, sig), Errors.BlsSignature__InvalidSignature());
    return teeAddress(pubKey);
  }

  function verify(bytes32 _digest, bytes calldata _pubKey, bytes calldata _sig) internal view returns (bool) {
    if (_pubKey.length != PUB_KEY_LENGTH || _sig.length != SIG_LENGTH || _isZero(_sig) || _isZero(_pubKey)) {
      return false;
    }
    bytes memory input = new bytes(768);
    _writeG1(input, 0, _sig);
    _writeNegG2Generator(input, 128);
    _writeHashToG1(input, 384, abi.encodePacked(_digest));
    _writeG2(input, 512, _pubKey);
    bool ok;
    uint256 result;
    assembly {
      ok := staticcall(PAIRING_GAS, PAIRING, add(input, 32), 768, 0x00, 32)
      result := mload(0x00)
    }
    return ok && result == 1;
  }

  function hashToG1(bytes32 _digest) internal view returns (bytes memory point) {
    point = new bytes(128);
    _writeHashToG1(point, 0, abi.encodePacked(_digest));
  }

  function isValidPubKey(bytes calldata _pubKey) internal view returns (bool ok) {
    if (_pubKey.length != PUB_KEY_LENGTH || _isZero(_pubKey)) {
      return false;
    }
    bytes memory input = new bytes(288);
    _writeG2(input, 0, _pubKey);
    assembly {
      mstore8(add(input, 319), 1)
      ok := staticcall(G2MSM_GAS, G2MSM, add(input, 32), 288, 0, 0)
    }
  }

  function _isZero(bytes calldata _data) private pure returns (bool) {
    for (uint256 i = 0; i < _data.length; i += 32) {
      uint256 word;
      assembly {
        word := calldataload(add(_data.offset, i))
      }
      if (i + 32 > _data.length) {
        word >>= (i + 32 - _data.length) * 8;
      }
      if (word != 0) {
        return false;
      }
    }
    return true;
  }

  function _writeFp(bytes memory _out, uint256 _at, bytes calldata _src, uint256 _from) private pure {
    assembly {
      calldatacopy(add(add(_out, 48), _at), add(_src.offset, _from), 48)
    }
  }

  function _writeG1(bytes memory _out, uint256 _at, bytes calldata _point) private pure {
    _writeFp(_out, _at, _point, 0);
    _writeFp(_out, _at + 64, _point, 48);
  }

  function _writeG2(bytes memory _out, uint256 _at, bytes calldata _point) private pure {
    _writeFp(_out, _at, _point, 48);
    _writeFp(_out, _at + 64, _point, 0);
    _writeFp(_out, _at + 128, _point, 144);
    _writeFp(_out, _at + 192, _point, 96);
  }

  function _writeNegG2Generator(bytes memory _out, uint256 _at) private pure {
    assembly {
      let p := add(add(_out, 32), _at)
      mstore(p, NEG_G2_X0_HI)
      mstore(add(p, 32), NEG_G2_X0_LO)
      mstore(add(p, 64), NEG_G2_X1_HI)
      mstore(add(p, 96), NEG_G2_X1_LO)
      mstore(add(p, 128), NEG_G2_Y0_HI)
      mstore(add(p, 160), NEG_G2_Y0_LO)
      mstore(add(p, 192), NEG_G2_Y1_HI)
      mstore(add(p, 224), NEG_G2_Y1_LO)
    }
  }

  function _writeHashToG1(bytes memory _out, uint256 _at, bytes memory _message) private view {
    bytes memory uniform = _expandMessageXmd(_message, 128);
    bytes memory modexpInput = new bytes(225);
    bytes memory points = new bytes(256);
    bool ok = true;
    for (uint256 i = 0; i < 2; i++) {
      assembly {
        let u := add(add(uniform, 32), mul(64, i))
        let q := add(modexpInput, 32)
        mstore(q, 64)
        mstore(add(q, 32), 1)
        mstore(add(q, 64), 64)
        mcopy(add(q, 96), u, 64)
        mstore8(add(q, 160), 1)
        mstore(add(q, 161), P_HI)
        mstore(add(q, 193), P_LO)
        ok := and(ok, staticcall(gas(), MODEXP, q, 225, u, 64))
        ok := and(ok, staticcall(gas(), MAP_FP_TO_G1, u, 64, add(add(points, 32), mul(128, i)), 128))
      }
    }
    assembly {
      ok := and(ok, staticcall(gas(), G1ADD, add(points, 32), 256, add(add(_out, 32), _at), 128))
    }
    require(ok, Errors.BlsSignature__PrecompileFailed());
  }

  function _expandMessageXmd(bytes memory _message, uint8 _length) private pure returns (bytes memory out) {
    bytes memory dst = DST;
    uint8 dstLength = uint8(dst.length);
    bytes32 b0 = sha256(abi.encodePacked(new bytes(64), _message, uint8(0), _length, uint8(0), dst, dstLength));
    bytes32 bi = sha256(abi.encodePacked(b0, uint8(1), dst, dstLength));
    out = new bytes(_length);
    uint256 ell = (uint256(_length) + 31) / 32;
    for (uint256 i = 1; i <= ell; i++) {
      assembly {
        mstore(add(add(out, 32), mul(32, sub(i, 1))), bi)
      }
      if (i < ell) {
        bi = sha256(abi.encodePacked(b0 ^ bi, uint8(i + 1), dst, dstLength));
      }
    }
  }
}
