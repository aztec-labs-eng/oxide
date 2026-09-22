// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {Errors} from "@periphery/Errors.sol";

contract AccountMetadataRegistry {
  event UserRecordUpdated(address indexed user, UserRecord record);
  event ResolverOperatorUpdated(address indexed resolverOperator, ResolverOperator entry);

  uint256 private constant SECP256K1_N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);
  uint256 private constant SECP256K1_P = (uint256(OxideConstants.K1_P_HI) << 128) | uint256(OxideConstants.K1_P_LO);

  address private constant BN254_PAIRING_PRECOMPILE = address(0x08);

  uint256 private constant BN254_G2_X_IM = 0x198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2;
  uint256 private constant BN254_G2_X_RE = 0x1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed;
  uint256 private constant BN254_G2_Y_IM = 0x090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b;
  uint256 private constant BN254_G2_Y_RE = 0x12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa;

  uint256 private constant BN254_NEG_G1_X = 1;
  uint256 private constant BN254_NEG_G1_Y =
    21_888_242_871_839_275_222_246_405_745_257_275_088_696_311_157_297_823_662_689_037_894_645_226_208_581;

  uint256 private constant BN254_FR =
    21_888_242_871_839_275_222_246_405_745_257_275_088_548_364_400_416_034_343_698_204_186_575_808_495_617;

  uint256 private constant PAIRING_PRECOMPILE_GAS = 150_000;

  struct K1Point {
    uint256 x;
    uint256 y;
  }

  struct G1Point {
    uint256 x;
    uint256 y;
  }

  struct G2Point {
    uint256 xIm;
    uint256 xRe;
    uint256 yIm;
    uint256 yRe;
  }

  struct UserRecord {
    bytes32 l2Address;
    uint256 rollupVersion;
    K1Point publicKey;
    G2Point bn254Key;
    address resolverOperator;
  }

  struct ResolverOperator {
    K1Point publicKey;
    G1Point bn254KeyG1;
    G2Point bn254KeyG2;
    bytes32 l2Address;
    string url;
    address oxidePortal;
  }

  INameRegistry public immutable NAME_REGISTRY;

  mapping(address => UserRecord) public userRecords;
  mapping(address => ResolverOperator) public resolverOperators;

  constructor(INameRegistry nameRegistry) {
    require(address(nameRegistry) != address(0), Errors.AccountMetadataRegistry__ZeroNameRegistry());
    NAME_REGISTRY = nameRegistry;
  }

  function setUserRecord(address user, UserRecord calldata record) external {
    _checkMsgSenderAuthorizedToUpdate(user);
    _isValidPublicKey(record.publicKey);
    _isValidBn254Key(record.bn254Key);
    _isValidL2Address(record.l2Address);
    userRecords[user] = record;
    emit UserRecordUpdated(user, record);
  }

  function updateL2Address(address user, bytes32 l2Address, uint256 rollupVersion) external {
    _checkMsgSenderAuthorizedToUpdate(user);
    UserRecord storage record = _getUserRecordStorage(user);
    _isValidL2Address(l2Address);
    record.l2Address = l2Address;
    record.rollupVersion = rollupVersion;
    emit UserRecordUpdated(user, record);
  }

  function updatePublicKey(address user, K1Point calldata publicKey) external {
    _checkMsgSenderAuthorizedToUpdate(user);
    _isValidPublicKey(publicKey);
    UserRecord storage record = _getUserRecordStorage(user);
    record.publicKey = publicKey;
    emit UserRecordUpdated(user, record);
  }

  function updateBn254Key(address user, G2Point calldata bn254Key) external {
    _checkMsgSenderAuthorizedToUpdate(user);
    _isValidBn254Key(bn254Key);
    UserRecord storage record = _getUserRecordStorage(user);
    record.bn254Key = bn254Key;
    emit UserRecordUpdated(user, record);
  }

  function updateUserResolverOperator(address user, address resolverOperator) external {
    _checkMsgSenderAuthorizedToUpdate(user);
    UserRecord storage record = _getUserRecordStorage(user);
    record.resolverOperator = resolverOperator;
    emit UserRecordUpdated(user, record);
  }

  function getUserRecord(address user) external view returns (UserRecord memory) {
    return _getUserRecordStorage(user);
  }

  function hasUserRecord(address user) external view returns (bool) {
    return userRecords[user].publicKey.x != 0;
  }

  function _checkMsgSenderAuthorizedToUpdate(address user) internal view {
    require(
      msg.sender == user || msg.sender == NAME_REGISTRY.registrationController(),
      Errors.AccountMetadataRegistry__Unauthorized(msg.sender, user)
    );
  }

  function _getUserRecordStorage(address user) internal view returns (UserRecord storage record) {
    record = userRecords[user];
    require(record.publicKey.x != 0, Errors.AccountMetadataRegistry__UserRecordNotFound(user));
  }

  function setResolverOperator(ResolverOperator calldata entry) external {
    if (bytes(entry.url).length == 0) revert Errors.AccountMetadataRegistry__EmptyResolverOperatorURL();
    if (entry.oxidePortal == address(0)) revert Errors.AccountMetadataRegistry__EmptyOxidePortal();
    if (entry.l2Address == bytes32(0)) revert Errors.AccountMetadataRegistry__EmptyResolverOperatorL2Address();
    _isValidPublicKey(entry.publicKey);
    _isValidResolverOperatorBn254Keys(entry.bn254KeyG1, entry.bn254KeyG2);

    resolverOperators[msg.sender] = entry;
    emit ResolverOperatorUpdated(msg.sender, entry);
  }

  function getResolverOperator(address resolverOperator) external view returns (ResolverOperator memory) {
    ResolverOperator memory entry = resolverOperators[resolverOperator];
    if (bytes(entry.url).length == 0) {
      revert Errors.AccountMetadataRegistry__ResolverOperatorNotFound(resolverOperator);
    }
    return entry;
  }

  function _isValidPublicKey(K1Point memory pk) internal pure {
    if (pk.x == 0 || pk.x >= SECP256K1_N || pk.y >= SECP256K1_P) {
      revert Errors.AccountMetadataRegistry__InvalidPublicKey();
    }
    uint256 xSquared = mulmod(pk.x, pk.x, SECP256K1_P);
    uint256 xCubed = mulmod(xSquared, pk.x, SECP256K1_P);
    uint256 xCubedPlus7 = addmod(xCubed, 7, SECP256K1_P);
    uint256 ySquared = mulmod(pk.y, pk.y, SECP256K1_P);
    if (ySquared != xCubedPlus7) revert Errors.AccountMetadataRegistry__InvalidPublicKey();
  }

  function _isValidL2Address(bytes32 l2Address) internal pure {
    if (uint256(l2Address) >= BN254_FR) revert Errors.AccountMetadataRegistry__InvalidL2Address();
  }

  function _isValidBn254Key(G2Point memory key) internal view {
    if (key.xIm == 0 && key.xRe == 0 && key.yIm == 0 && key.yRe == 0) {
      revert Errors.AccountMetadataRegistry__InvalidBn254Key();
    }
    (bool success,) = BN254_PAIRING_PRECOMPILE.staticcall{
      gas: PAIRING_PRECOMPILE_GAS
    }(abi.encode(uint256(1), uint256(2), key.xIm, key.xRe, key.yIm, key.yRe));
    if (!success) revert Errors.AccountMetadataRegistry__InvalidBn254Key();
  }

  function _isValidResolverOperatorBn254Keys(G1Point memory a1, G2Point memory a2) internal view {
    if ((a1.x == 0 && a1.y == 0) || (a2.xIm == 0 && a2.xRe == 0 && a2.yIm == 0 && a2.yRe == 0)) {
      revert Errors.AccountMetadataRegistry__InvalidBn254Key();
    }
    (bool success, bytes memory output) = BN254_PAIRING_PRECOMPILE.staticcall{
      gas: PAIRING_PRECOMPILE_GAS
    }(
      abi.encode(
        a1.x,
        a1.y,
        BN254_G2_X_IM,
        BN254_G2_X_RE,
        BN254_G2_Y_IM,
        BN254_G2_Y_RE,
        BN254_NEG_G1_X,
        BN254_NEG_G1_Y,
        a2.xIm,
        a2.xRe,
        a2.yIm,
        a2.yRe
      )
    );
    if (!success) revert Errors.AccountMetadataRegistry__InvalidBn254Key();
    if (abi.decode(output, (uint256)) != 1) revert Errors.AccountMetadataRegistry__Bn254KeyMismatch();
  }
}
