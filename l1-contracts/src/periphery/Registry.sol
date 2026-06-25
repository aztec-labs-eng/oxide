// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IExtendedResolver} from "./interfaces/IExtendedResolver.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {SupportsInterface} from "./SupportsInterface.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

contract Registry is IExtendedResolver, SupportsInterface, EIP712 {
  // ---------------------------------------------------------------------------
  // Errors
  // ---------------------------------------------------------------------------

  /// @notice EIP-3668: directs the client to the user's resolver URL, then back to `resolveWithProof`.
  error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);
  /// @notice The inner resolution call is for a function we do not answer (only `addr(bytes32)` is supported).
  error UnsupportedResolverFunction(bytes4 selector);
  /// @notice The inner resolution call is too short to contain a selector plus a `bytes32` node.
  error MalformedResolveData();
  /// @notice The rollup version of the resolver does not match the rollup version of the user.
  error RollupVersionMismatch(uint256 resolverVersion, uint256 userVersion);
  /// @notice The proof returned by the resolver gateway failed verification.
  error InvalidProof();
  /// @notice The proof was generated for a different day than the current one (stale or future-dated).
  error StaleProof(uint32 proofDay, uint32 currentDay);
  /// @notice A public key / L2 address in the proof does not match the stored user record.
  error UserRecordMismatch();
  /// @notice The resolver public key in the proof does not match the stored resolver record.
  error ResolverRecordMismatch();
  /// @notice A user record was submitted with an empty (zero) name hash.
  error EmptyNameHash();
  /// @notice Signup was attempted by an address that already has a record.
  error UserAlreadyExists();
  /// @notice The name hash is already registered by a different user.
  error NameHashAlreadyRegistered();
  /// @notice A resolver record was submitted with an empty URL.
  error EmptyResolverURL();
  /// @notice A resolver record was submitted with an empty deposit pool.
  error EmptyDepositPool();
  /// @notice A resolver record was submitted with an empty deposit fee store.
  error EmptyDepositFeeStore();
  /// @notice Signup was attempted by an address that already has a resolver record.
  error ResolverAlreadyExists(address resolver);
  /// @notice An update was attempted by an address that has no resolver record, or a resolution
  ///         referenced a user whose resolver has no record.
  error ResolverNotFound(address resolver);
  /// @notice A user update or a resolution referenced a user that has no record.
  error UserNotFound();
  /// @notice The domain owner's name-claim authorization has expired (past its deadline).
  error DomainAuthExpired();
  /// @notice The domain owner's authorization nonce has already been consumed.
  error DomainNonceAlreadyUsed();
  /// @notice The name-claim authorization was not signed by the domain owner.
  error InvalidDomainSignature();

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------
  // Granular, field-level change events: every mutation to a user/resolver record emits the
  // affected field's old and new value, so the full record can be reconstructed from
  // logs alone. At creation the "old" value is the zero value for that field.

  /// @notice A new user record was created (keyed by the account address that owns it).
  event UserSignup(address indexed userAddress);
  /// @notice The user's name hash changed.
  event UserNameHashChange(address indexed userAddress, bytes32 oldNameHash, bytes32 newNameHash);
  /// @notice The user's L2 address and rollup version changed (they move in tandem).
  event UserL2AddressChange(
    address indexed userAddress,
    bytes32 oldL2Address,
    bytes32 newL2Address,
    uint256 oldRollupVersion,
    uint256 newRollupVersion
  );
  /// @notice The user's stealth-derivation public key changed.
  event UserStealthPublicKeyChange(
    address indexed userAddress, K1Point oldStealthPublicKey, K1Point newStealthPublicKey
  );
  /// @notice The user's resolver changed.
  event UserResolverChange(address indexed userAddress, address oldResolver, address newResolver);

  // Resolver records are keyed by the resolver's own address (`msg.sender`); same granular,
  // field-level change convention as the user events above.

  /// @notice A new resolver record was created.
  event ResolverSignup(address indexed resolver);
  /// @notice The resolver's gateway URL changed.
  event ResolverURLChange(address indexed resolver, string oldUrl, string newUrl);
  /// @notice The resolver's deposit pool changed.
  event ResolverDepositPoolChange(address indexed resolver, IDepositPool oldDepositPool, IDepositPool newDepositPool);
  /// @notice The resolver's deposit fee store changed.
  event ResolverDepositFeeStoreChange(
    address indexed resolver, IDepositFeeStore oldDepositFeeStore, IDepositFeeStore newDepositFeeStore
  );
  /// @notice The resolver's stealth-derivation public key changed.
  event ResolverStealthPublicKeyChange(
    address indexed resolver, K1Point oldStealthPublicKey, K1Point newStealthPublicKey
  );

  // ---------------------------------------------------------------------------
  // Types and constants
  // ---------------------------------------------------------------------------

  /// @dev ENS `addr(bytes32 node)` selector (ENSIP-1); the only resolution we answer.
  bytes4 private constant ADDR_SELECTOR = 0x3b3b57de;
  /// @dev Seconds per day; the proof's `day` is the day index `timestamp / SECONDS_PER_DAY` its prover observed.
  uint256 private constant SECONDS_PER_DAY = 86_400;
  /// @dev Grace window around midnight: a proof whose `day` matches any timestamp within this margin of
  ///      `block.timestamp` is accepted, so a proof minted just before a day boundary survives submission
  ///      just after it (and vice versa).
  uint256 private constant DAY_BOUNDARY_GRACE = 30 minutes;
  /// @dev Number of public inputs the resolver circuit exposes (see resolver_circuit `ResolutionPublicInputs`).
  ///      recipient_hash(1) + recovery_address(1) + user_pk(4) + l2_address(1) + resolver_pk(4) + day(1).
  uint256 private constant PUBLIC_INPUTS_LENGTH = 12;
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
    K1Point stealthPublicKey; // used for stealth address derivation
    address resolver;
  }

  struct Resolver {
    K1Point stealthPublicKey; // used for stealth address derivation
    string url;
    IDepositPool depositPool;
    IDepositFeeStore depositFeeStore;
  }

  /// @dev Decoded form of the resolver circuit's public-inputs vector.
  struct ResolutionPublicInputs {
    bytes32 recipientHash;
    address recoveryAddress;
    K1Point userPublicKey;
    bytes32 userL2Address;
    K1Point resolverPublicKey;
    uint32 day;
  }

  /// @dev A domain-owner authorization to claim a name hash. `signature` is a secp256k1 EIP-712
  ///      signature by `domainOwner` over a `NameClaim`; valid until `deadline`, single-use per `nonce`.
  struct DomainAuth {
    uint256 nonce;
    uint256 deadline;
    bytes signature;
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  mapping(address => User) public users; // account address => User
  mapping(bytes32 => address) public userByNameHash; // nameHash => account address
  mapping(address => Resolver) public resolvers;
  address[] private resolverAddresses;
  // Domain-owner authorization nonces
  mapping(uint256 => bool) public usedDomainOwnerNonces;

  IVerifier public immutable verifier;
  /// @notice Address whose secp256k1 signature gates every name-hash claim (signup + name change).
  address public immutable domainOwner;

  constructor(IVerifier _verifier, address _domainOwner) EIP712("Oxide Registry", "1") {
    verifier = _verifier;
    domainOwner = _domainOwner;
  }

  function supportsInterface(bytes4 interfaceID) public pure override returns (bool) {
    return interfaceID == type(IExtendedResolver).interfaceId || super.supportsInterface(interfaceID);
  }

  // ---------------------------------------------------------------------------
  // CCIP resolution (ENSIP-10 + EIP-3668)
  // ---------------------------------------------------------------------------

  /// @dev Loads the user and resolver records backing `nameHash`, reverting if the name is not
  ///      registered, the user's resolver has no record, or the resolver's deposit pool serves a
  ///      different rollup version than the user.
  function _loadResolutionRecords(bytes32 nameHash)
    internal
    view
    returns (User storage user, Resolver storage resolver)
  {
    user = users[userByNameHash[nameHash]];
    if (user.nameHash == bytes32(0)) revert UserNotFound();

    resolver = resolvers[user.resolver];
    if (bytes(resolver.url).length == 0) revert ResolverNotFound(user.resolver);

    uint256 resolverVersion = resolver.depositPool.rollupVersion();
    if (resolverVersion != user.rollupVersion) {
      revert RollupVersionMismatch(resolverVersion, user.rollupVersion);
    }
  }

  /// @inheritdoc IExtendedResolver
  function resolve(bytes calldata name, bytes calldata data) external view override returns (bytes memory) {
    bytes32 nameHash = _extractNameHash(data);
    (, Resolver storage resolver) = _loadResolutionRecords(nameHash);

    string[] memory urls = new string[](1);
    urls[0] = resolver.url;

    bytes memory callData = abi.encodeWithSelector(Registry.resolve.selector, name, data);
    revert OffchainLookup(address(this), urls, callData, this.resolveWithProof.selector, abi.encode(nameHash));
  }

  /// @dev Extracts the ENS namehash (`node`) from an ENSIP-10 inner resolution call. `data` is the
  ///      ABI-encoded call to the underlying resolver function, where `node` is always the first
  ///      argument: `selector (4 bytes) ++ abi.encode(bytes32 node, ...)`. We only answer
  ///      `addr(bytes32)`, so any other selector reverts.
  function _extractNameHash(bytes calldata data) internal pure returns (bytes32) {
    if (data.length != 36) revert MalformedResolveData();
    // casting to 'bytes4' is safe because we only want the leading function selector and the
    // length check above guarantees at least 4 bytes are present.
    // forge-lint: disable-next-line(unsafe-typecast)
    bytes4 selector = bytes4(data);
    if (selector != ADDR_SELECTOR) revert UnsupportedResolverFunction(selector);
    return bytes32(data[4:36]);
  }

  /// @notice EIP-3668 callback: verify the resolver's proof and return the CREATE2 deposit address.
  function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
    bytes32 nameHash = abi.decode(extraData, (bytes32));
    (User storage user, Resolver storage resolver) = _loadResolutionRecords(nameHash);

    (bytes memory proof, bytes32[] memory publicInputs) = abi.decode(response, (bytes, bytes32[]));
    if (!verifier.verify(proof, publicInputs)) revert InvalidProof();

    ResolutionPublicInputs memory resolution = _deserializePublicInputs(publicInputs);

    // Accept any day index spanned by [block.timestamp - grace, block.timestamp + grace]. Away from a
    // boundary that is a single day; within `DAY_BOUNDARY_GRACE` of midnight it spans two adjacent days.
    uint256 earliestDay = (block.timestamp - DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    uint256 latestDay = (block.timestamp + DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    if (resolution.day < earliestDay || resolution.day > latestDay) {
      // forge-lint: disable-next-line(unsafe-typecast)
      revert StaleProof(resolution.day, uint32(block.timestamp / SECONDS_PER_DAY));
    }

    // Bind the proven keys / L2 address to the stored records.
    if (
      resolution.userPublicKey.x != user.stealthPublicKey.x || resolution.userPublicKey.y != user.stealthPublicKey.y
        || resolution.userL2Address != user.l2Address
    ) revert UserRecordMismatch();

    if (
      resolution.resolverPublicKey.x != resolver.stealthPublicKey.x
        || resolution.resolverPublicKey.y != resolver.stealthPublicKey.y
    ) {
      revert ResolverRecordMismatch();
    }

    return abi.encode(
      SIPAFactory.computeAddress(
        resolution.recipientHash,
        resolution.recoveryAddress,
        user.rollupVersion,
        address(resolver.depositPool),
        address(resolver.depositFeeStore)
      )
    );
  }

  function _deserializePublicInputs(bytes32[] memory publicInputs)
    internal
    pure
    returns (ResolutionPublicInputs memory resolution)
  {
    assert(publicInputs.length == PUBLIC_INPUTS_LENGTH);

    resolution.recipientHash = publicInputs[0];
    // casting to 'address' is safe because the circuit derives `recovery_address` as a 160-bit
    // Ethereum address, so the high bits are zero.
    // forge-lint: disable-next-line(unsafe-typecast)
    resolution.recoveryAddress = address(uint160(uint256(publicInputs[1])));
    resolution.userPublicKey = _deserializeK1Point(publicInputs, 2);
    resolution.userL2Address = publicInputs[6];
    resolution.resolverPublicKey = _deserializeK1Point(publicInputs, 7);
    // casting to 'uint32' is safe because the circuit constrains `day` to a u32.
    resolution.day = uint32(uint256(publicInputs[11]));
  }

  /// @dev Reassembles a K1Point from four consecutive 128-bit limbs in `publicInputs`, laid out as
  ///      (xlo, xhi, ylo, yhi) starting at `offset`
  function _deserializeK1Point(bytes32[] memory publicInputs, uint256 offset)
    internal
    pure
    returns (K1Point memory point)
  {
    point.x = (uint256(publicInputs[offset + 1]) << 128) | uint256(publicInputs[offset]);
    point.y = (uint256(publicInputs[offset + 3]) << 128) | uint256(publicInputs[offset + 2]);
  }

  // ---------------------------------------------------------------------------
  // SIPA Factory
  // ---------------------------------------------------------------------------

  /// @notice Predicts the CREATE2 address of the SIPA for a given deposit, without deploying it.
  function predictDepositAddress(
    bytes32 recipientHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore
  ) external view returns (address) {
    return SIPAFactory.computeAddress(recipientHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore);
  }

  /// @notice Deploys the SIPA for a given deposit at its deterministic CREATE2 address.
  function deployDeposit(
    bytes32 recipientHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore
  ) external returns (address) {
    return SIPAFactory.deploy(recipientHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore);
  }

  // ---------------------------------------------------------------------------
  // User entry management
  // ---------------------------------------------------------------------------

  /// @dev Verifies `domainAuth` is a live, unused domain-owner authorization of `nameHash` for
  ///      `userAddress`, then burns its nonce. Gates every name-hash claim (signup and name change).
  function _consumeDomainAuth(bytes32 nameHash, address userAddress, DomainAuth calldata domainAuth) internal {
    if (block.timestamp > domainAuth.deadline) revert DomainAuthExpired();
    if (usedDomainOwnerNonces[domainAuth.nonce]) revert DomainNonceAlreadyUsed();

    bytes32 structHash =
      keccak256(abi.encode(NAME_CLAIM_TYPEHASH, nameHash, userAddress, domainAuth.nonce, domainAuth.deadline));
    if (ECDSA.recover(_hashTypedDataV4(structHash), domainAuth.signature) != domainOwner) {
      revert InvalidDomainSignature();
    }

    usedDomainOwnerNonces[domainAuth.nonce] = true;
  }

  /// @notice Creates the caller's user record. The caller is the account address that owns it; the
  ///         domain owner must have authorized the name hash for that address.
  function userSignup(User calldata user, DomainAuth calldata domainAuth) external {
    if (user.nameHash == bytes32(0)) revert EmptyNameHash();
    if (users[msg.sender].nameHash != bytes32(0)) revert UserAlreadyExists();
    if (userByNameHash[user.nameHash] != address(0)) revert NameHashAlreadyRegistered();

    _consumeDomainAuth(user.nameHash, msg.sender, domainAuth);

    users[msg.sender] = user;
    userByNameHash[user.nameHash] = msg.sender;

    emit UserSignup(msg.sender);
    emit UserNameHashChange(msg.sender, 0, user.nameHash);
    emit UserL2AddressChange(msg.sender, 0, user.l2Address, 0, user.rollupVersion);
    emit UserStealthPublicKeyChange(msg.sender, K1Point(0, 0), user.stealthPublicKey);
    emit UserResolverChange(msg.sender, address(0), user.resolver);
  }

  function getUser(address userAddress) external view returns (User memory) {
    return users[userAddress];
  }

  /// @notice Updates the caller's L2 address and rollup version (they move in tandem).
  function updateUserL2Address(bytes32 l2Address, uint256 rollupVersion) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert UserNotFound();
    emit UserL2AddressChange(msg.sender, user.l2Address, l2Address, user.rollupVersion, rollupVersion);
    user.l2Address = l2Address;
    user.rollupVersion = rollupVersion;
  }

  /// @notice Updates the caller's name hash, moving the `userByNameHash` reverse mapping with it.
  function updateUserNameHash(bytes32 nameHash, DomainAuth calldata domainAuth) external {
    if (nameHash == bytes32(0)) revert EmptyNameHash();
    if (userByNameHash[nameHash] != address(0)) revert NameHashAlreadyRegistered();

    User storage user = users[msg.sender];
    bytes32 oldNameHash = user.nameHash;
    if (oldNameHash == bytes32(0)) revert UserNotFound();

    _consumeDomainAuth(nameHash, msg.sender, domainAuth);

    delete userByNameHash[oldNameHash];
    userByNameHash[nameHash] = msg.sender;

    emit UserNameHashChange(msg.sender, oldNameHash, nameHash);
    user.nameHash = nameHash;
  }

  /// @notice Updates the caller's stealth-derivation public key.
  function updateUserStealthPublicKey(K1Point calldata stealthPublicKey) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert UserNotFound();
    emit UserStealthPublicKeyChange(msg.sender, user.stealthPublicKey, stealthPublicKey);
    user.stealthPublicKey = stealthPublicKey;
  }

  /// @notice Updates the caller's resolver.
  function updateUserResolver(address resolver) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert UserNotFound();
    emit UserResolverChange(msg.sender, user.resolver, resolver);
    user.resolver = resolver;
  }

  // ---------------------------------------------------------------------------
  // Resolver entry management
  // ---------------------------------------------------------------------------

  function resolverSignup(Resolver calldata resolver) external {
    if (bytes(resolver.url).length == 0) {
      revert EmptyResolverURL();
    }

    if (bytes(resolvers[msg.sender].url).length != 0) {
      revert ResolverAlreadyExists(msg.sender);
    }

    if (address(resolver.depositPool) == address(0)) {
      revert EmptyDepositPool();
    }

    if (address(resolver.depositFeeStore) == address(0)) {
      revert EmptyDepositFeeStore();
    }

    resolvers[msg.sender] = resolver;
    resolverAddresses.push(msg.sender);

    emit ResolverSignup(msg.sender);
    emit ResolverURLChange(msg.sender, "", resolver.url);
    emit ResolverDepositPoolChange(msg.sender, IDepositPool(address(0)), resolver.depositPool);
    emit ResolverDepositFeeStoreChange(msg.sender, IDepositFeeStore(address(0)), resolver.depositFeeStore);
    emit ResolverStealthPublicKeyChange(msg.sender, K1Point(0, 0), resolver.stealthPublicKey);
  }

  function getResolver(address resolver) external view returns (Resolver memory) {
    return resolvers[resolver];
  }

  function getResolvers() external view returns (address[] memory) {
    return resolverAddresses;
  }

  /// @dev Resolver records are keyed by `msg.sender`; a non-empty URL marks an existing record
  ///      (every signup sets one). Reverts if the caller has not signed up.
  modifier onlyRegisteredResolver() {
    if (bytes(resolvers[msg.sender].url).length == 0) {
      revert ResolverNotFound(msg.sender);
    }
    _;
  }

  /// @notice Updates the calling resolver's gateway URL.
  function updateResolverURL(string calldata url) external onlyRegisteredResolver {
    if (bytes(url).length == 0) {
      revert EmptyResolverURL();
    }

    Resolver storage resolver = resolvers[msg.sender];
    emit ResolverURLChange(msg.sender, resolver.url, url);
    resolver.url = url;
  }

  /// @notice Updates the calling resolver's deposit pool.
  function updateResolverDepositPool(IDepositPool depositPool) external onlyRegisteredResolver {
    if (address(depositPool) == address(0)) {
      revert EmptyDepositPool();
    }

    Resolver storage resolver = resolvers[msg.sender];
    emit ResolverDepositPoolChange(msg.sender, resolver.depositPool, depositPool);
    resolver.depositPool = depositPool;
  }

  /// @notice Updates the calling resolver's deposit fee store.
  function updateResolverDepositFeeStore(IDepositFeeStore depositFeeStore) external onlyRegisteredResolver {
    if (address(depositFeeStore) == address(0)) {
      revert EmptyDepositFeeStore();
    }

    Resolver storage resolver = resolvers[msg.sender];
    emit ResolverDepositFeeStoreChange(msg.sender, resolver.depositFeeStore, depositFeeStore);
    resolver.depositFeeStore = depositFeeStore;
  }

  /// @notice Updates the calling resolver's stealth-derivation public key.
  function updateResolverStealthPublicKey(K1Point calldata stealthPublicKey) external onlyRegisteredResolver {
    Resolver storage resolver = resolvers[msg.sender];
    emit ResolverStealthPublicKeyChange(msg.sender, resolver.stealthPublicKey, stealthPublicKey);
    resolver.stealthPublicKey = stealthPublicKey;
  }
}
