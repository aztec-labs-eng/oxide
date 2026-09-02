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

  /// @notice EIP-712 type hash for a domain-owner authorization.
  bytes32 private constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");

  struct K1Point {
    uint256 x;
    uint256 y;
  }

  struct User {
    bytes32 nameHash;
    bytes32 l2Address;
    uint256 rollupVersion; // updated in tandem with l2Address
    K1Point publicKey;
    address resolverOperator; // which gateway operator serves this user
    address resolver; // resolver contract used by this user
  }

  struct ResolverOperator {
    K1Point publicKey;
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

  /// @notice Updates the caller's public key. The new key applies to later resolutions only.
  ///
  ///         This function does not invalidate any previous keys. A SIPA resolved under a previous key keeps the
  ///         recovery address derived from that key, because the recovery address is part of the SIPA's address. The
  ///         holder of the previous key can still recover funds sent to those SIPAs, but not to any SIPAs created after
  ///         the public key update, using the new key.
  function updateUserPublicKey(K1Point calldata publicKey) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();
    _isValidPublicKey(publicKey);
    user.publicKey = publicKey;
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

    _isValidPublicKey(resolverOperator.publicKey);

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
}
