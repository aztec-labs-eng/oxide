// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title AccountMetadataRegistry
/// @notice The public directory a sender needs to pay someone by name. For each user it holds the L2 account
///         payments should reach, the public key a payment address is derived against, and which resolver operator
///         answers for them. Resolver operators publish their own entry here too, so a sender can find the gateway
///         that will do the derivation.
/// @dev Records are written by the user themselves or by the registration controller the `NameRegistry` names.
///      A record exists once its public key is set, which is what the existence checks test.
contract AccountMetadataRegistry {
  /// @notice A user's record was created or changed. Carries the record in full.
  event UserRecordUpdated(address indexed user, UserRecord record);

  /// @notice A resolver operator published or changed its entry.
  event ResolverOperatorUpdated(address indexed resolverOperator, ResolverOperator entry);

  uint256 private constant SECP256K1_N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);
  uint256 private constant SECP256K1_P = (uint256(OxideConstants.K1_P_HI) << 128) | uint256(OxideConstants.K1_P_LO);

  /// @dev An uncompressed secp256k1 public key.
  struct K1Point {
    uint256 x;
    uint256 y;
  }

  struct UserRecord {
    bytes32 l2Address;
    uint256 rollupVersion; // the rollup `l2Address` lives on; the two are written together
    K1Point publicKey;
    address resolverOperator; // gateway operator serving this user
  }

  struct ResolverOperator {
    K1Point publicKey;
    bytes32 l2Address; // L2 account the operator broadcasts payment notes from
    string url; // CCIP gateway URL of the operator's resolver service
    address oxidePortal;
  }

  INameRegistry public immutable NAME_REGISTRY;

  mapping(address => UserRecord) public userRecords;
  mapping(address => ResolverOperator) public resolverOperators;

  /// @param nameRegistry Registry whose registration controller may write on a user's behalf.
  constructor(INameRegistry nameRegistry) {
    require(address(nameRegistry) != address(0), Errors.AccountMetadataRegistry__ZeroNameRegistry());
    NAME_REGISTRY = nameRegistry;
  }

  // ---------------------------------------------------------------------------
  // User records
  // ---------------------------------------------------------------------------

  /// @notice Writes `user`'s whole record, creating it if there is none.
  /// @dev Callable by `user` or the registration controller. Reverts unless the public key is a valid secp256k1
  ///      point. The named resolver operator need not have published an entry yet; resolution fails until it does.
  /// @param user Address the record belongs to.
  /// @param record The record to store, replacing any existing one.
  function setUserRecord(address user, UserRecord calldata record) external {
    _checkMsgSenderAuthorizedToUpdate(user);
    _isValidPublicKey(record.publicKey);
    userRecords[user] = record;
    emit UserRecordUpdated(user, record);
  }

  /// @notice Points `user`'s record at a different L2 account.
  /// @dev Callable by `user` or the registration controller. Reverts if `user` has no record.
  /// @param user Address the record belongs to.
  /// @param l2Address L2 account payments should reach.
  /// @param rollupVersion Rollup that address lives on.
  function updateL2Address(address user, bytes32 l2Address, uint256 rollupVersion) external {
    _checkMsgSenderAuthorizedToUpdate(user);
    UserRecord storage record = _getUserRecordStorage(user);
    record.l2Address = l2Address;
    record.rollupVersion = rollupVersion;
    emit UserRecordUpdated(user, record);
  }

  /// @notice Replaces the public key payment addresses are derived against.
  ///
  ///         Earlier keys are not revoked, they simply stop being used. A payment address derived under an earlier
  ///         key keeps the recovery address that key produced, so whoever holds that key can still recover funds
  ///         sent to it. Addresses derived after this call answer to the new key alone.
  /// @dev Callable by `user` or the registration controller. Reverts if `user` has no record, or unless the key is
  ///      a valid secp256k1 point.
  /// @param user Address the record belongs to.
  /// @param publicKey The new secp256k1 public key.
  function updatePublicKey(address user, K1Point calldata publicKey) external {
    _checkMsgSenderAuthorizedToUpdate(user);
    _isValidPublicKey(publicKey);
    UserRecord storage record = _getUserRecordStorage(user);
    record.publicKey = publicKey;
    emit UserRecordUpdated(user, record);
  }

  /// @notice Moves the user to a different resolver operator.
  /// @dev Callable by `user` or the registration controller. Reverts if `user` has no record.
  /// @param user Address the record belongs to.
  /// @param resolverOperator Operator that should answer for this user.
  function updateUserResolverOperator(address user, address resolverOperator) external {
    _checkMsgSenderAuthorizedToUpdate(user);
    UserRecord storage record = _getUserRecordStorage(user);
    record.resolverOperator = resolverOperator;
    emit UserRecordUpdated(user, record);
  }

  /// @notice The record held for `user`. Reverts if there is none.
  function getUserRecord(address user) external view returns (UserRecord memory) {
    return _getUserRecordStorage(user);
  }

  /// @notice Whether `user` has a record.
  function hasUserRecord(address user) external view returns (bool) {
    return userRecords[user].publicKey.x != 0;
  }

  /// @dev Only the user and the registry's registration controller may write a user's record.
  function _checkMsgSenderAuthorizedToUpdate(address user) internal view {
    require(
      msg.sender == user || msg.sender == NAME_REGISTRY.registrationController(),
      Errors.AccountMetadataRegistry__Unauthorized(msg.sender, user)
    );
  }

  /// @dev A stored key always has a nonzero x, so a zero one means no record.
  function _getUserRecordStorage(address user) internal view returns (UserRecord storage record) {
    record = userRecords[user];
    require(record.publicKey.x != 0, Errors.AccountMetadataRegistry__UserRecordNotFound(user));
  }

  // ---------------------------------------------------------------------------
  // Resolver operators
  // ---------------------------------------------------------------------------

  /// @notice Publishes the caller's own resolver operator entry, replacing any earlier one.
  /// @dev Permissionless: an operator is only ever reachable through the users who name it. Every field must be
  ///      set and the public key must be a valid secp256k1 point.
  /// @param entry The entry to publish for `msg.sender`.
  function setResolverOperator(ResolverOperator calldata entry) external {
    if (bytes(entry.url).length == 0) revert Errors.AccountMetadataRegistry__EmptyResolverOperatorURL();
    if (entry.oxidePortal == address(0)) revert Errors.AccountMetadataRegistry__EmptyOxidePortal();
    if (entry.l2Address == bytes32(0)) revert Errors.AccountMetadataRegistry__EmptyResolverOperatorL2Address();
    _isValidPublicKey(entry.publicKey);

    resolverOperators[msg.sender] = entry;
    emit ResolverOperatorUpdated(msg.sender, entry);
  }

  /// @notice The entry published by `resolverOperator`. Reverts if there is none.
  /// @dev A published entry always has a non-empty url, so an empty one means no entry.
  function getResolverOperator(address resolverOperator) external view returns (ResolverOperator memory) {
    ResolverOperator memory entry = resolverOperators[resolverOperator];
    if (bytes(entry.url).length == 0) {
      revert Errors.AccountMetadataRegistry__ResolverOperatorNotFound(resolverOperator);
    }
    return entry;
  }

  /// @dev Reverts unless `pk` is a nonzero point on secp256k1. The nonzero x is also what marks a record as
  ///      present.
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
}
