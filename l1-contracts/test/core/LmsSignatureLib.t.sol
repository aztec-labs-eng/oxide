// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Test, stdJson} from "forge-std/Test.sol";
import {LmsSignatureLib} from "@core/lib/LmsSignatureLib.sol";

contract LmsSignatureLibHarness {
  function verify(bytes calldata _publicKey, bytes calldata _message, bytes calldata _signature)
    external
    view
    returns (bool)
  {
    return LmsSignatureLib.verify(_publicKey, _message, _signature);
  }

  function computeRoot(bytes16 _identifier, bytes calldata _message, bytes calldata _signature)
    external
    view
    returns (bytes24)
  {
    return LmsSignatureLib.computeRoot(_identifier, _message, _signature);
  }

  function verifyGas(bytes calldata _publicKey, bytes calldata _message, bytes calldata _signature)
    external
    view
    returns (bool ok, uint256 gasUsed)
  {
    bytes memory publicKey = _publicKey;
    bytes memory message = _message;
    uint256 before = gasleft();
    ok = LmsSignatureLib.verify(publicKey, message, _signature);
    gasUsed = before - gasleft();
  }
}

contract LmsSignatureLibTest is Test {
  using stdJson for string;

  uint256 internal constant RANDOM_VECTORS = 16;
  uint256 internal constant MAX_VERIFY_GAS = 200_000;

  LmsSignatureLibHarness internal harness;
  string internal json;

  struct Vector {
    bytes pub;
    bytes sig;
    bytes msg;
  }

  function setUp() public {
    harness = new LmsSignatureLibHarness();
    json = vm.readFile("test/fixtures/lms/vectors.json");
  }

  function _vector(string memory _path) internal view returns (Vector memory v) {
    v.pub = json.readBytes(string.concat(_path, ".pub"));
    v.sig = json.readBytes(string.concat(_path, ".sig"));
    v.msg = json.readBytes(string.concat(_path, ".msg"));
  }

  function _rfc() internal view returns (Vector memory) {
    return _vector(".rfc9858_a4");
  }

  function _random(uint256 _i) internal view returns (Vector memory) {
    return _vector(string.concat(".random[", vm.toString(_i), "]"));
  }

  function test_rfc9858KnownAnswer() public view {
    Vector memory v = _rfc();
    assertEq(v.sig.length, LmsSignatureLib.SIGNATURE_LENGTH);
    assertEq(v.pub.length, LmsSignatureLib.PUBLIC_KEY_LENGTH);
    assertEq(string(v.msg), "Test message for SHA256/192 w=4");
    assertTrue(harness.verify(v.pub, v.msg, v.sig));
    bytes24 root = harness.computeRoot(bytes16(0x404142434445464748494a4b4c4d4e4f), v.msg, v.sig);
    assertEq(root, bytes24(0x9c08a50d170406869892802ee4142fcdeac990f110c2460c));
  }

  function test_hsslmsVectors() public view {
    for (uint256 i = 0; i < RANDOM_VECTORS; i++) {
      Vector memory v = _random(i);
      assertTrue(harness.verify(v.pub, v.msg, v.sig), vm.toString(i));
    }
  }

  function test_verifyGasBench() public {
    uint256 maxGas;
    uint256 total;
    for (uint256 i = 0; i <= RANDOM_VECTORS; i++) {
      Vector memory v = i == RANDOM_VECTORS ? _rfc() : _random(i);
      (bool ok, uint256 gasUsed) = harness.verifyGas(v.pub, v.msg, v.sig);
      assertTrue(ok);
      total += gasUsed;
      if (gasUsed > maxGas) maxGas = gasUsed;
    }
    emit log_named_uint("max verify gas", maxGas);
    emit log_named_uint("mean verify gas", total / (RANDOM_VECTORS + 1));
    assertLe(maxGas, MAX_VERIFY_GAS);
  }

  function test_rejectsWrongMessage() public view {
    Vector memory v = _rfc();
    v.msg[0] ^= 0x01;
    assertFalse(harness.verify(v.pub, v.msg, v.sig));
    assertFalse(harness.verify(v.pub, bytes.concat(_rfc().msg, hex"00"), v.sig));
    assertFalse(harness.verify(v.pub, "", v.sig));
  }

  function test_rejectsWrongIdentifier() public view {
    Vector memory v = _rfc();
    v.pub[8] ^= 0x01;
    assertFalse(harness.verify(v.pub, v.msg, v.sig));
  }

  function test_rejectsWrongRoot() public view {
    Vector memory v = _rfc();
    v.pub[47] ^= 0x01;
    assertFalse(harness.verify(v.pub, v.msg, v.sig));
  }

  function test_rejectsOtherSignersSignature() public view {
    Vector memory a = _random(0);
    Vector memory b = _random(1);
    assertFalse(harness.verify(a.pub, b.msg, b.sig));
  }

  function test_rejectsTamperedRegions() public view {
    uint256[6] memory offsets = [uint256(3), 8, 31, 32, 1255, 1260];
    for (uint256 i = 0; i < offsets.length; i++) {
      Vector memory v = _rfc();
      v.sig[offsets[i]] ^= 0x01;
      assertFalse(harness.verify(v.pub, v.msg, v.sig), vm.toString(offsets[i]));
    }
    Vector memory last = _rfc();
    last.sig[last.sig.length - 1] ^= 0x01;
    assertFalse(harness.verify(last.pub, last.msg, last.sig));
  }

  function testFuzz_rejectsAnyFlippedSignatureBit(uint256 _offset, uint8 _bit, uint256 _vectorIndex) public view {
    _vectorIndex = bound(_vectorIndex, 0, RANDOM_VECTORS - 1);
    Vector memory v = _random(_vectorIndex);
    _offset = bound(_offset, 0, v.sig.length - 1);
    v.sig[_offset] ^= bytes1(uint8(1) << (_bit % 8));
    try harness.verify(v.pub, v.msg, v.sig) returns (bool ok) {
      assertFalse(ok);
    } catch {
      assertTrue(_offset < 8 || (_offset >= 1256 && _offset < 1260));
    }
  }

  function testFuzz_rejectsAnyFlippedMessageBit(uint256 _offset, uint8 _bit) public view {
    Vector memory v = _random(7);
    _offset = bound(_offset, 0, v.msg.length - 1);
    v.msg[_offset] ^= bytes1(uint8(1) << (_bit % 8));
    assertFalse(harness.verify(v.pub, v.msg, v.sig));
  }

  function test_revertsOnSignatureLength() public {
    Vector memory v = _rfc();
    bytes memory short = new bytes(v.sig.length - 1);
    vm.expectRevert(
      abi.encodeWithSelector(LmsSignatureLib.LmsSignatureLib__InvalidSignatureLength.selector, v.sig.length - 1)
    );
    harness.verify(v.pub, v.msg, short);

    bytes memory long = bytes.concat(v.sig, hex"00");
    vm.expectRevert(
      abi.encodeWithSelector(LmsSignatureLib.LmsSignatureLib__InvalidSignatureLength.selector, v.sig.length + 1)
    );
    harness.verify(v.pub, v.msg, long);
  }

  function test_revertsOnSignatureTypes() public {
    Vector memory v = _rfc();
    v.sig[7] = 0x08;
    vm.expectRevert(
      abi.encodeWithSelector(LmsSignatureLib.LmsSignatureLib__UnsupportedSignatureType.selector, 0x0d, 0x08)
    );
    harness.verify(v.pub, v.msg, v.sig);

    v = _rfc();
    v.sig[1259] = 0x0c;
    vm.expectRevert(
      abi.encodeWithSelector(LmsSignatureLib.LmsSignatureLib__UnsupportedSignatureType.selector, 0x0c, 0x07)
    );
    harness.verify(v.pub, v.msg, v.sig);
  }

  function test_revertsOnLeafIndexOutOfRange() public {
    Vector memory v = _rfc();
    v.sig[1] = 0x10;
    uint32 q = uint32(bytes4(bytes.concat(v.sig[0], v.sig[1], v.sig[2], v.sig[3])));
    assertEq(q, 1 << 20 | 0x64);
    vm.expectRevert(abi.encodeWithSelector(LmsSignatureLib.LmsSignatureLib__LeafIndexOutOfRange.selector, q));
    harness.verify(v.pub, v.msg, v.sig);
  }

  function test_revertsOnPublicKeyLength() public {
    Vector memory v = _rfc();
    bytes memory pub = bytes.concat(v.pub, hex"00");
    vm.expectRevert(abi.encodeWithSelector(LmsSignatureLib.LmsSignatureLib__InvalidPublicKeyLength.selector, 49));
    harness.verify(pub, v.msg, v.sig);
  }

  function test_revertsOnPublicKeyTypes() public {
    Vector memory v = _rfc();
    v.pub[3] = 0x0e;
    vm.expectRevert(
      abi.encodeWithSelector(LmsSignatureLib.LmsSignatureLib__UnsupportedPublicKeyType.selector, 0x0e, 0x07)
    );
    harness.verify(v.pub, v.msg, v.sig);

    v = _rfc();
    v.pub[7] = 0x03;
    vm.expectRevert(
      abi.encodeWithSelector(LmsSignatureLib.LmsSignatureLib__UnsupportedPublicKeyType.selector, 0x0d, 0x03)
    );
    harness.verify(v.pub, v.msg, v.sig);
  }
}
