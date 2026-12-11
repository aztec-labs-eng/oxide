// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {BlsSignatureLib} from "@core/lib/BlsSignatureLib.sol";

library BlsTestSigner {
  uint256 internal constant R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;

  bytes internal constant NEG_G2 =
    hex"00000000000000000000000000000000024aa2b2f08f0a91260805272dc51051c6e47ad4fa403b02b4510b647ae3d1770bac0326a805bbefd48056c8c121bdb80000000000000000000000000000000013e02b6052719f607dacd3a088274f65596bd0d09920b61ab5da61bbdc7f5049334cf11213945d57e5ac7d055d042b7e000000000000000000000000000000000d1b3cc2c7027888be51d9ef691d77bcb679afda66c73f17f9ee3837a55024f78c71363275a75d75d86bab79f74782aa0000000000000000000000000000000013fa4d4a0ad8b1ce186ed5061789213d993923066dddaf1040bc3ff59f825c78df74f2d75467e25e0f55f8a00fa030ed";

  function pubKey(uint256 _sk) internal view returns (bytes memory) {
    (bool ok, bytes memory out) = address(0x0e).staticcall(abi.encodePacked(NEG_G2, R - (_sk % R)));
    require(ok, "g2msm");
    return bytes.concat(_fp(out, 64), _fp(out, 0), _fp(out, 192), _fp(out, 128));
  }

  function teeAddress(uint256 _sk) internal view returns (address) {
    return BlsSignatureLib.teeAddress(pubKey(_sk));
  }

  function sign(uint256 _sk, bytes32 _digest) internal view returns (bytes memory) {
    (bool ok, bytes memory out) = address(0x0c).staticcall(abi.encodePacked(BlsSignatureLib.hashToG1(_digest), _sk));
    require(ok, "g1msm");
    return bytes.concat(pubKey(_sk), _fp(out, 0), _fp(out, 64));
  }

  function _fp(bytes memory _point, uint256 _at) private pure returns (bytes memory fp) {
    fp = new bytes(48);
    for (uint256 i = 0; i < 48; i++) {
      fp[i] = _point[_at + 16 + i];
    }
  }
}
