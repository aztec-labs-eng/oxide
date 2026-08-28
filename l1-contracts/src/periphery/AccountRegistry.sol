// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {IAccountRegistry, DomainAuth} from "./interfaces/IAccountRegistry.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Errors} from "@periphery/Errors.sol";

contract AccountRegistry is IAccountRegistry, EIP712, Ownable {
  event NameClaimed(
    address indexed userAddress, bytes32 indexed nameHash, uint256 nonce, uint256 deadline, bytes signature
  );
  event UserUpdated(address indexed userAddress, User user);
  event ResolverOperatorUpdated(address indexed resolverOperatorAddress, ResolverOperator resolverOperator);
  event ResolverUpdated(address oldResolver, address newResolver);
  event DomainOwnerUpdated(address oldDomainOwner, address newDomainOwner);
  event RegistrationControllerUpdated(address indexed oldController, address indexed newController);

  uint256 private constant SECP256K1_N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);
  uint256 private constant SECP256K1_P = (uint256(OxideConstants.K1_P_HI) << 128) | uint256(OxideConstants.K1_P_LO);

  address private constant BN254_PAIRING_PRECOMPILE = address(0x08);

  /// @dev BN254 G2 generator, EIP-197 coefficient order (imaginary before real).
  uint256 private constant BN254_G2_X_IM = 0x198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2;
  uint256 private constant BN254_G2_X_RE = 0x1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed;
  uint256 private constant BN254_G2_Y_IM = 0x090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b;
  uint256 private constant BN254_G2_Y_RE = 0x12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa;

  /// @dev y-coordinate of -g1 = (1, p - 2) on BN254, where p is the base-field modulus.
  uint256 private constant BN254_NEG_G1_Y =
    21_888_242_871_839_275_222_246_405_745_257_275_088_696_311_157_297_823_662_689_037_894_645_226_208_581;

  /// @notice EIP-712 type hash for a domain-owner authorization.
  bytes32 private constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");

  struct K1Point {
    uint256 x;
    uint256 y;
  }

  struct G1Point {
    uint256 x;
    uint256 y;
  }

  /// @dev BN254 G2 point, EIP-197 coefficient order (imaginary before real).
  struct G2Point {
    uint256 xIm;
    uint256 xRe;
    uint256 yIm;
    uint256 yRe;
  }

  struct User {
    bytes32 nameHash;
    bytes32 l2Address;
    uint256 rollupVersion; // updated in tandem with l2Address
      // TODO(benesjan): the v1 (circuit) flow also derives its shared secret from this key; v2 uses it only as the
      // recovery-tweak base. Drop this note with the v1 module.
    K1Point publicKey;
    G2Point bn254Key; // "B2", pairs with the SIPA v2 shared-secret derivation
    address resolverOperator; // which gateway operator serves this user
    address resolver; // resolver contract used by this user
  }

  /// @dev Both BN254 keys must carry one scalar (`e(A1, g2) = e(g1, A2)`, checked at every write), or a record could
  ///      verify resolutions under one scalar and be unrecoverable under another. The v1 circuit's secp256k1 key is
  ///      not stored here; it lives on the v1 `Resolver` module.
  struct ResolverOperator {
    G1Point bn254KeyG1; // "A1"
    G2Point bn254KeyG2; // "A2"
    bytes32 l2Address; // L2 account the resolver operator broadcasts SIPA notes from
    string url; // CCIP gateway URL of the operator's resolver service
    address oxidePortal;
    IDepositFeeStore depositFeeStore;
  }

  mapping(address => User) public users; // account address => User
  mapping(bytes32 => address) public userByNameHash; // nameHash => account address
  mapping(address => ResolverOperator) public resolverOperators;
  // Domain-owner authorization nonces
  mapping(uint256 => bool) public usedDomainOwnerNonces;

  /// @notice Address whose signature gates every name-hash claim
  address public override domainOwner;
  /// @notice Address of the latest Resolver contract.
  address public latestResolver;

  /// @notice A contract controlling user registration/name claiming
  address public override registrationController;

  constructor(address _owner, address _domainOwner, address _initialResolver)
    EIP712("Oxide AccountRegistry", "1")
    Ownable(_owner)
  {
    require(_initialResolver != address(0), Errors.AccountRegistry__ZeroResolver());
    domainOwner = _domainOwner;
    latestResolver = _initialResolver;
  }

  function updateDomainOwner(address newDomainOwner) external onlyOwner {
    emit DomainOwnerUpdated(domainOwner, newDomainOwner);
    domainOwner = newDomainOwner;
  }

  function updateRegistrationController(address controller) external onlyOwner {
    require(controller != address(0), Errors.AccountRegistry__ZeroRegistrationController());
    emit RegistrationControllerUpdated(registrationController, controller);
    registrationController = controller;
  }

  function updateResolver(address resolver) external onlyOwner {
    require(resolver != address(0), Errors.AccountRegistry__ZeroResolver());
    emit ResolverUpdated(latestResolver, resolver);
    latestResolver = resolver;
  }

  // ---------------------------------------------------------------------------
  // User entry management
  // ---------------------------------------------------------------------------

  /// @dev Verifies `domainAuth` is a live, unused domain-owner authorization of `nameHash` for
  ///      `userAddress`, then burns its nonce. Gates every name-hash claim (registration and name change).
  function _consumeDomainAuth(bytes32 nameHash, address userAddress, DomainAuth calldata domainAuth) internal {
    if (block.timestamp > domainAuth.deadline) revert Errors.AccountRegistry__DomainAuthExpired();
    if (usedDomainOwnerNonces[domainAuth.nonce]) revert Errors.AccountRegistry__DomainNonceAlreadyUsed();

    bytes32 structHash =
      keccak256(abi.encode(NAME_CLAIM_TYPEHASH, nameHash, userAddress, domainAuth.nonce, domainAuth.deadline));
    if (ECDSA.recover(_hashTypedDataV4(structHash), domainAuth.signature) != domainOwner) {
      revert Errors.AccountRegistry__InvalidDomainSignature();
    }

    usedDomainOwnerNonces[domainAuth.nonce] = true;

    emit NameClaimed(userAddress, nameHash, domainAuth.nonce, domainAuth.deadline, domainAuth.signature);
  }

  function registerUser(bytes calldata recordData, DomainAuth calldata domainAuth) external override {
    require(msg.sender == registrationController, Errors.AccountRegistry__CallerNotRegistrationController(msg.sender));

    (address owner, User memory user) = abi.decode(recordData, (address, User));
    require(user.nameHash != bytes32(0), Errors.AccountRegistry__EmptyNameHash());

    // The claim consumed below binds (nameHash, owner), so a claim for another name cannot register this one. The
    // name must be free here and the owner must not already hold a record.
    require(userByNameHash[user.nameHash] == address(0), Errors.AccountRegistry__NameHashAlreadyRegistered());
    require(users[owner].nameHash == bytes32(0), Errors.AccountRegistry__UserAlreadyExists());
    _isValidPublicKey(user.publicKey);
    _isValidBn254Key(user.bn254Key);

    // Consume the claim: deadline, nonce burn, domain-owner signature, and the NameClaimed event, on-chain forever.
    _consumeDomainAuth(user.nameHash, owner, domainAuth);

    // The record's `resolver` field is ignored: users do not pick resolution modules, so the record is stamped with
    // the latest one and may refresh to a later one through `updateUserResolver`.
    user.resolver = latestResolver;
    users[owner] = user;
    userByNameHash[user.nameHash] = owner;

    emit UserUpdated(owner, user);
  }

  function getUser(address userAddress) external view returns (User memory) {
    return users[userAddress];
  }

  function getUserByNameHash(bytes32 nameHash) external view returns (address userAddress, User memory user) {
    userAddress = userByNameHash[nameHash];
    user = users[userAddress];
  }

  /// @notice Updates the caller's L2 address and rollup version (they move in tandem).
  function updateUserL2Address(bytes32 l2Address, uint256 rollupVersion) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();
    user.l2Address = l2Address;
    user.rollupVersion = rollupVersion;
    emit UserUpdated(msg.sender, user);
  }

  /// @notice Updates the caller's name hash, moving the `userByNameHash` reverse mapping with it.
  function updateUserNameHash(bytes32 nameHash, DomainAuth calldata domainAuth) external {
    if (nameHash == bytes32(0)) revert Errors.AccountRegistry__EmptyNameHash();
    if (userByNameHash[nameHash] != address(0)) revert Errors.AccountRegistry__NameHashAlreadyRegistered();

    User storage user = users[msg.sender];
    bytes32 oldNameHash = user.nameHash;
    if (oldNameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();

    _consumeDomainAuth(nameHash, msg.sender, domainAuth);

    delete userByNameHash[oldNameHash];
    userByNameHash[nameHash] = msg.sender;

    user.nameHash = nameHash;
    emit UserUpdated(msg.sender, user);
  }

  /// @notice Updates the caller's public key.
  function updateUserPublicKey(K1Point calldata publicKey) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();
    _isValidPublicKey(publicKey);
    user.publicKey = publicKey;
    emit UserUpdated(msg.sender, user);
  }

  /// @notice Updates the caller's BN254 G2 key.
  function updateUserBn254Key(G2Point calldata bn254Key) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();
    _isValidBn254Key(bn254Key);
    user.bn254Key = bn254Key;
    emit UserUpdated(msg.sender, user);
  }

  /// @notice Updates the caller's resolver operator.
  function updateUserResolverOperator(address resolverOperator) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();
    user.resolverOperator = resolverOperator;
    emit UserUpdated(msg.sender, user);
  }

  /// @notice Updates the caller's resolver to the current `latestResolver`.
  function updateUserResolver() external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();
    user.resolver = latestResolver;
    emit UserUpdated(msg.sender, user);
  }

  function getResolverOperator(address resolverOperator) external view returns (ResolverOperator memory) {
    return resolverOperators[resolverOperator];
  }

  function updateResolverOperator(ResolverOperator calldata resolverOperator) external {
    if (bytes(resolverOperator.url).length == 0) {
      revert Errors.AccountRegistry__EmptyResolverOperatorURL();
    }

    if (resolverOperator.oxidePortal == address(0)) {
      revert Errors.AccountRegistry__EmptyOxidePortal();
    }

    if (address(resolverOperator.depositFeeStore) == address(0)) {
      revert Errors.AccountRegistry__EmptyDepositFeeStore();
    }

    if (resolverOperator.l2Address == bytes32(0)) {
      revert Errors.AccountRegistry__EmptyResolverOperatorL2Address();
    }

    _isValidResolverOperatorBn254Keys(resolverOperator.bn254KeyG1, resolverOperator.bn254KeyG2);

    resolverOperators[msg.sender] = resolverOperator;

    emit ResolverOperatorUpdated(msg.sender, resolverOperator);
  }

  function _isValidPublicKey(K1Point memory pk) internal pure {
    if (pk.x == 0 || pk.x >= SECP256K1_N || pk.y >= SECP256K1_P) {
      revert Errors.AccountRegistry__InvalidPublicKey();
    }

    // On-curve check `y^2 == x^3 + 7`, matching OpenZeppelin's internal `P256.isValidPublicKey`.
    uint256 xSquared = mulmod(pk.x, pk.x, SECP256K1_P);
    uint256 xCubed = mulmod(xSquared, pk.x, SECP256K1_P);
    uint256 xCubedPlus7 = addmod(xCubed, 7, SECP256K1_P);
    uint256 ySquared = mulmod(pk.y, pk.y, SECP256K1_P);
    if (ySquared != xCubedPlus7) revert Errors.AccountRegistry__InvalidPublicKey();
  }

  /// @dev Infinity is rejected explicitly; the precompile call with g1 rejects everything else non-canonical,
  ///      off-twist or outside the prime-order subgroup. The returned pairing bit is ignored.
  function _isValidBn254Key(G2Point memory key) internal view {
    if (key.xIm == 0 && key.xRe == 0 && key.yIm == 0 && key.yRe == 0) {
      revert Errors.AccountRegistry__InvalidBn254Key();
    }
    (bool success,) =
      BN254_PAIRING_PRECOMPILE.staticcall(abi.encode(uint256(1), uint256(2), key.xIm, key.xRe, key.yIm, key.yRe));
    if (!success) revert Errors.AccountRegistry__InvalidBn254Key();
  }

  /// @dev Call success proves both points valid; a `1` result proves one scalar: `e(A1, g2) * e(-g1, A2) = 1` iff
  ///      `e(A1, g2) = e(g1, A2)`. Infinity is rejected first — a double infinity would pass the product check.
  function _isValidResolverOperatorBn254Keys(G1Point memory a1, G2Point memory a2) internal view {
    if ((a1.x == 0 && a1.y == 0) || (a2.xIm == 0 && a2.xRe == 0 && a2.yIm == 0 && a2.yRe == 0)) {
      revert Errors.AccountRegistry__InvalidBn254Key();
    }
    (bool success, bytes memory output) = BN254_PAIRING_PRECOMPILE.staticcall(
      abi.encode(
        a1.x,
        a1.y,
        BN254_G2_X_IM,
        BN254_G2_X_RE,
        BN254_G2_Y_IM,
        BN254_G2_Y_RE,
        uint256(1),
        BN254_NEG_G1_Y,
        a2.xIm,
        a2.xRe,
        a2.yIm,
        a2.yRe
      )
    );
    if (!success) revert Errors.AccountRegistry__InvalidBn254Key();
    if (abi.decode(output, (uint256)) != 1) revert Errors.AccountRegistry__Bn254KeyMismatch();
  }
}
