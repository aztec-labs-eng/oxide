// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IExtendedResolver} from "./IExtendedResolver.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {SupportsInterface} from "./SupportsInterface.sol";
import {Create2} from "@oz/utils/Create2.sol";
import {StealthDeposit} from "../deposit/StealthDeposit.sol";
import {IDepositPool} from "../deposit/IDepositPool.sol";
import {WebAuthn} from "@oz5/utils/cryptography/WebAuthn.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";
import {EIP712} from "@oz/utils/cryptography/EIP712.sol";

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
  error RollupVersionMismatch(uint32 resolverVersion, uint32 userVersion);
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
  /// @notice Signup was attempted with a zero `userIdentifier`
  error EmptyUserIdentifier();
  /// @notice A user record was submitted without any authorization keys.
  error EmptyAuthKeys();
  /// @notice Signup was attempted for a `userIdentifier` that already has a record.
  error UserAlreadyExists();
  /// @notice The name hash is already registered to a different `userIdentifier`.
  error NameHashAlreadyRegistered();
  /// @notice A resolver record was submitted with an empty URL.
  error EmptyResolverURL();
  /// @notice A resolver record was submitted with an empty deposit pool.
  error EmptyDepositPool();
  /// @notice A resolver record was submitted with an empty subsidy manager.
  error EmptySubsidyManager();
  /// @notice Signup was attempted by an address that already has a resolver record.
  error ResolverAlreadyExists(address resolver);
  /// @notice An update was attempted by an address that has no resolver record, or a resolution
  ///         referenced a user whose resolver has no record.
  error ResolverNotFound(address resolver);
  /// @notice A user update or a resolution referenced a user that has no record.
  error UserNotFound();
  /// @notice A user update referenced a key index outside the user's `keys` array.
  error AuthKeyIndexOutOfBounds();
  /// @notice The nonce has already authorized an update.
  error NonceAlreadyUsed();
  /// @notice A WebAuthn authorization's deadline has passed.
  error AuthExpired();
  /// @notice The WebAuthn assertion did not verify against the referenced key.
  error InvalidSignature();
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

  /// @notice A new user record was created.
  event UserSignup(bytes32 indexed userIdentifier);
  /// @notice The user's name hash changed.
  event UserNameHashChange(bytes32 indexed userIdentifier, bytes32 oldNameHash, bytes32 newNameHash);
  /// @notice The user's L2 address and rollup version changed (they move in tandem).
  event UserL2AddressChange(
    bytes32 indexed userIdentifier,
    bytes32 oldL2Address,
    bytes32 newL2Address,
    uint32 oldRollupVersion,
    uint32 newRollupVersion
  );
  /// @notice The user's stealth-derivation public key changed.
  event UserStealthPublicKeyChange(
    bytes32 indexed userIdentifier, K1Point oldStealthPublicKey, K1Point newStealthPublicKey
  );
  /// @notice The user's resolver changed.
  event UserResolverChange(bytes32 indexed userIdentifier, address oldResolver, address newResolver);
  /// @notice An authorization key was appended to the user's auth key set at `index`.
  event UserAuthKeyAdded(bytes32 indexed userIdentifier, uint256 authKeyIndex, AuthKey authKey);
  /// @notice The authorization key at `authKeyIndex` was removed (swap-and-pop).
  event UserAuthKeyRemoved(bytes32 indexed userIdentifier, uint256 authKeyIndex);
  /// @notice Swap-and-pop relocated the auth key at `fromAuthKeyIndex` (the former last auth key) to `toAuthKeyIndex`.
  event UserAuthKeyMoved(bytes32 indexed userIdentifier, uint256 fromAuthKeyIndex, uint256 toAuthKeyIndex);

  // Resolver records are keyed by the resolver's own address (`msg.sender`); same granular,
  // field-level change convention as the user events above.

  /// @notice A new resolver record was created.
  event ResolverSignup(address indexed resolver);
  /// @notice The resolver's gateway URL changed.
  event ResolverURLChange(address indexed resolver, string oldUrl, string newUrl);
  /// @notice The resolver's deposit pool changed.
  event ResolverDepositPoolChange(address indexed resolver, IDepositPool oldDepositPool, IDepositPool newDepositPool);
  /// @notice The resolver's subsidy manager changed.
  event ResolverSubsidyManagerChange(address indexed resolver, address oldSubsidyManager, address newSubsidyManager);
  /// @notice The resolver's stealth-derivation public key changed.
  event ResolverStealthPublicKeyChange(
    address indexed resolver, K1Point oldStealthPublicKey, K1Point newStealthPublicKey
  );

  // ---------------------------------------------------------------------------
  // Types and constants
  // ---------------------------------------------------------------------------

  /// @dev ENS `addr(bytes32 node)` selector (ENSIP-1); the only resolution we answer.
  bytes4 private constant ADDR_SELECTOR = 0x3b3b57de;
  /// @dev Seconds per day; the proof's `day` must equal `block.timestamp / SECONDS_PER_DAY`.
  uint256 private constant SECONDS_PER_DAY = 86_400;
  /// @dev Number of public inputs the resolver circuit exposes (see resolver_circuit `ResolutionPublicInputs`).
  ///      recipient_hash(1) + recovery_address(1) + user_pk(4) + l2_address(1) + resolver_pk(4) + day(1).
  uint256 private constant PUBLIC_INPUTS_LENGTH = 12;
  /// @dev EIP-712 type hash for a domain-owner authorization binding a name hash to an R1 public key.
  ///      Used identically by signup and name change: the key the domain owner authorizes is the same
  ///      key that signs (WebAuthn) over the operation, so neither path can be front-run — only that
  ///      key's holder can produce the matching assertion.
  bytes32 private constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,uint256 keyX,uint256 keyY,uint256 nonce,uint256 deadline)");

  struct K1Point {
    uint256 x;
    uint256 y;
  }

  struct R1Point {
    uint256 x;
    uint256 y;
  }

  struct AuthKey {
    R1Point key;
    bytes metadata;
  }

  // TODO: Evaluate if it's worth to promote this to a custom ethereum account contract.
  struct User {
    bytes32 nameHash;
    bytes32 l2Address;
    uint32 rollupVersion; // updated in tandem with l2Address
    K1Point stealthPublicKey; // used for stealth address derivation
    AuthKey[] authKeys; // R1 keys authorized to update this entry
    address resolver;
  }

  struct Resolver {
    K1Point stealthPublicKey; // used for stealth address derivation
    string url;
    IDepositPool depositPool;
    address subsidyManager; // TODO we might be able to move this to the sweep() function in StealthDeposit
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

  mapping(bytes32 => User) public users; // userIdentifier => User
  mapping(bytes32 => bytes32) public userIdentifiers; // nameHash => userIdentifier
  mapping(address => Resolver) public resolvers;
  // TODO: Evaluate moving the nonces to a strict increasing counter.
  // Each (userIdentifier, nonce) authorizes exactly one user update
  mapping(bytes32 => mapping(uint256 => bool)) public usedNonces;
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
    user = users[userIdentifiers[nameHash]];
    if (user.nameHash == bytes32(0)) revert UserNotFound();

    resolver = resolvers[user.resolver];
    if (bytes(resolver.url).length == 0) revert ResolverNotFound(user.resolver);

    uint32 resolverVersion = resolver.depositPool.rollupVersion();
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

    // TODO: Add a small grace window to allow for day boundary conditions.
    // forge-lint: disable-next-line(unsafe-typecast)
    uint32 currentDay = uint32(block.timestamp / SECONDS_PER_DAY);
    if (resolution.day != currentDay) revert StaleProof(resolution.day, currentDay);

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
      _deriveDepositAddress(
        resolution.recipientHash,
        resolution.recoveryAddress,
        user.rollupVersion,
        address(resolver.depositPool),
        resolver.subsidyManager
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
  // StealthDeposit Factory
  // ---------------------------------------------------------------------------

  /// @notice Predicts the CREATE2 address of the StealthDeposit for a given deposit, without deploying it.
  function predictDepositAddress(
    bytes32 recipientHash,
    address recoveryAddress,
    uint32 rollupVersion,
    address depositPool,
    address subsidyManager
  ) external view returns (address) {
    return _deriveDepositAddress(recipientHash, recoveryAddress, rollupVersion, depositPool, subsidyManager);
  }

  /// @notice Deploys the StealthDeposit for a given deposit at its deterministic CREATE2 address.
  function deployDeposit(
    bytes32 recipientHash,
    address recoveryAddress,
    uint32 rollupVersion,
    address depositPool,
    address subsidyManager
  ) external returns (address) {
    return Create2.deploy(
      0, bytes32(0), _depositInitCode(recipientHash, recoveryAddress, rollupVersion, depositPool, subsidyManager)
    );
  }

  /// @dev CREATE2 address with deployer = address(this) and a constant zero salt.
  function _deriveDepositAddress(
    bytes32 recipientHash,
    address recoveryAddress,
    uint32 rollupVersion,
    address depositPool,
    address subsidyManager
  ) internal view returns (address) {
    return Create2.computeAddress(
      bytes32(0),
      keccak256(_depositInitCode(recipientHash, recoveryAddress, rollupVersion, depositPool, subsidyManager))
    );
  }

  /// @dev CREATE2 init code: StealthDeposit creation code with the ABI-encoded constructor args appended.
  function _depositInitCode(
    bytes32 recipientHash,
    address recoveryAddress,
    uint32 rollupVersion,
    address depositPool,
    address subsidyManager
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(
      type(StealthDeposit).creationCode,
      abi.encode(recipientHash, recoveryAddress, rollupVersion, depositPool, subsidyManager)
    );
  }

  // ---------------------------------------------------------------------------
  // User entry management
  // ---------------------------------------------------------------------------

  /// @dev Verifies `domainAuth` is a live, unused domain-owner authorization of `nameHash` for the R1
  ///      public key `key`, then burns its nonce. Gates every name-hash claim (signup and name change).
  function _consumeDomainAuth(bytes32 nameHash, R1Point memory key, DomainAuth calldata domainAuth) internal {
    if (block.timestamp > domainAuth.deadline) revert DomainAuthExpired();
    if (usedDomainOwnerNonces[domainAuth.nonce]) revert DomainNonceAlreadyUsed();

    bytes32 structHash =
      keccak256(abi.encode(NAME_CLAIM_TYPEHASH, nameHash, key.x, key.y, domainAuth.nonce, domainAuth.deadline));
    if (ECDSA.recover(_hashTypedDataV4(structHash), domainAuth.signature) != domainOwner) {
      revert InvalidDomainSignature();
    }

    usedDomainOwnerNonces[domainAuth.nonce] = true;
  }

  /// @notice Creates a user record under the caller-chosen `userIdentifier`. The caller
  ///         proves control of the auth key (`authKeys[0]`) with a WebAuthn assertion over the entire
  ///         call, and the domain owner must have authorized the nameHash for that key.
  function userSignup(
    bytes32 userIdentifier,
    User calldata user,
    uint256 deadline,
    WebAuthn.WebAuthnAuth calldata auth,
    DomainAuth calldata domainAuth
  ) external {
    if (user.nameHash == bytes32(0)) {
      revert EmptyNameHash();
    }

    if (userIdentifier == bytes32(0)) {
      revert EmptyUserIdentifier();
    }

    if (user.authKeys.length == 0) {
      revert EmptyAuthKeys();
    }

    if (users[userIdentifier].nameHash != bytes32(0)) {
      revert UserAlreadyExists();
    }

    if (userIdentifiers[user.nameHash] != bytes32(0)) {
      revert NameHashAlreadyRegistered();
    }

    if (block.timestamp > deadline) revert AuthExpired();

    R1Point calldata authKey = user.authKeys[0].key;

    // User signs over the whole operation (incl. `deadline`) with his auth key.
    // Domain owner separately authorizes this nameHash for this auth key.
    bytes32 challenge =
      keccak256(abi.encode(block.chainid, address(this), this.userSignup.selector, userIdentifier, user, deadline));
    // forge-lint: disable-next-line(unsafe-typecast)
    if (!WebAuthn.verify(
        abi.encodePacked(challenge),
        auth,
        bytes32(authKey.x),
        bytes32(authKey.y),
        false /* requireUV */
      )) {
      revert InvalidSignature();
    }

    _consumeDomainAuth(user.nameHash, authKey, domainAuth);

    users[userIdentifier] = user;
    userIdentifiers[user.nameHash] = userIdentifier;

    emit UserSignup(userIdentifier);
    emit UserNameHashChange(userIdentifier, 0, user.nameHash);
    emit UserL2AddressChange(userIdentifier, 0, user.l2Address, 0, user.rollupVersion);
    emit UserStealthPublicKeyChange(userIdentifier, K1Point(0, 0), user.stealthPublicKey);
    emit UserResolverChange(userIdentifier, address(0), user.resolver);
    for (uint256 i = 0; i < user.authKeys.length; i++) {
      emit UserAuthKeyAdded(userIdentifier, i, user.authKeys[i]);
    }
  }

  function getUser(bytes32 userIdentifier) external view returns (User memory) {
    return users[userIdentifier];
  }

  /// @dev Authorizes a user-record update with a WebAuthn assertion (`auth`) from `authKeys[keyIndex]`, valid
  ///      until `deadline`, then burns the (userIdentifier, nonce) pair. Reverts otherwise.
  ///      `operationHash` binds the function selector, the expected current (old) values of the fields being
  ///      changed, and the new values: an authorization signed against a value that has since changed can no
  ///      longer execute, so concurrent signed updates cannot be replayed out of order to restore stale state.
  function _verifyOperationAuthorizedByUser(
    bytes32 userIdentifier,
    uint256 keyIndex,
    uint256 nonce,
    uint256 deadline,
    bytes32 operationHash,
    WebAuthn.WebAuthnAuth calldata auth
  ) internal {
    User storage user = users[userIdentifier];
    if (user.nameHash == bytes32(0)) revert UserNotFound();
    if (keyIndex >= user.authKeys.length) revert AuthKeyIndexOutOfBounds();
    if (block.timestamp > deadline) revert AuthExpired();
    if (usedNonces[userIdentifier][nonce]) revert NonceAlreadyUsed();

    bytes32 challenge =
      keccak256(abi.encode(block.chainid, address(this), userIdentifier, nonce, deadline, operationHash));

    R1Point storage key = user.authKeys[keyIndex].key;
    // forge-lint: disable-next-line(unsafe-typecast)
    if (!WebAuthn.verify(
        abi.encodePacked(challenge),
        auth,
        bytes32(key.x),
        bytes32(key.y),
        false /* requireUV */
      )) {
      revert InvalidSignature();
    }

    usedNonces[userIdentifier][nonce] = true;
  }

  /// @notice Updates a user's L2 address and rollup version (they move in tandem).
  function updateUserL2Address(
    bytes32 userIdentifier,
    bytes32 l2Address,
    uint32 rollupVersion,
    uint256 keyIndex,
    uint256 nonce,
    uint256 deadline,
    WebAuthn.WebAuthnAuth calldata auth
  ) external {
    User storage user = users[userIdentifier];
    _verifyOperationAuthorizedByUser(
      userIdentifier,
      keyIndex,
      nonce,
      deadline,
      keccak256(
        abi.encode(this.updateUserL2Address.selector, user.l2Address, user.rollupVersion, l2Address, rollupVersion)
      ),
      auth
    );

    emit UserL2AddressChange(userIdentifier, user.l2Address, l2Address, user.rollupVersion, rollupVersion);
    user.l2Address = l2Address;
    user.rollupVersion = rollupVersion;
  }

  /// @notice Updates a user's name hash, moving the `userIdentifiers` reverse mapping with it.
  function updateUserNameHash(
    bytes32 userIdentifier,
    bytes32 nameHash,
    uint256 keyIndex,
    uint256 nonce,
    uint256 deadline,
    WebAuthn.WebAuthnAuth calldata auth,
    DomainAuth calldata domainAuth
  ) external {
    User storage user = users[userIdentifier];
    _verifyOperationAuthorizedByUser(
      userIdentifier,
      keyIndex,
      nonce,
      deadline,
      keccak256(abi.encode(this.updateUserNameHash.selector, user.nameHash, nameHash)),
      auth
    );

    if (nameHash == bytes32(0)) revert EmptyNameHash();
    if (userIdentifiers[nameHash] != bytes32(0)) revert NameHashAlreadyRegistered();

    // Same binding as signup: the domain owner authorized this name for the key that signed this change.
    _consumeDomainAuth(nameHash, user.authKeys[keyIndex].key, domainAuth);

    bytes32 oldNameHash = user.nameHash;

    delete userIdentifiers[oldNameHash];
    userIdentifiers[nameHash] = userIdentifier;

    emit UserNameHashChange(userIdentifier, oldNameHash, nameHash);
    user.nameHash = nameHash;
  }

  /// @notice Updates a user's stealth-derivation public key.
  function updateUserStealthPublicKey(
    bytes32 userIdentifier,
    K1Point calldata stealthPublicKey,
    uint256 keyIndex,
    uint256 nonce,
    uint256 deadline,
    WebAuthn.WebAuthnAuth calldata auth
  ) external {
    User storage user = users[userIdentifier];
    _verifyOperationAuthorizedByUser(
      userIdentifier,
      keyIndex,
      nonce,
      deadline,
      keccak256(abi.encode(this.updateUserStealthPublicKey.selector, user.stealthPublicKey, stealthPublicKey)),
      auth
    );

    emit UserStealthPublicKeyChange(userIdentifier, user.stealthPublicKey, stealthPublicKey);
    user.stealthPublicKey = stealthPublicKey;
  }

  /// @notice Updates a user's resolver.
  function updateUserResolver(
    bytes32 userIdentifier,
    address resolver,
    uint256 keyIndex,
    uint256 nonce,
    uint256 deadline,
    WebAuthn.WebAuthnAuth calldata auth
  ) external {
    User storage user = users[userIdentifier];
    _verifyOperationAuthorizedByUser(
      userIdentifier,
      keyIndex,
      nonce,
      deadline,
      keccak256(abi.encode(this.updateUserResolver.selector, user.resolver, resolver)),
      auth
    );

    emit UserResolverChange(userIdentifier, user.resolver, resolver);
    user.resolver = resolver;
  }

  /// @notice Appends an authorization key to a user's key set. Authorized by an existing key.
  function addUserAuthKey(
    bytes32 userIdentifier,
    AuthKey calldata key,
    uint256 signatureKeyIndex,
    uint256 nonce,
    uint256 deadline,
    WebAuthn.WebAuthnAuth calldata auth
  ) external {
    _verifyOperationAuthorizedByUser(
      userIdentifier, signatureKeyIndex, nonce, deadline, keccak256(abi.encode(this.addUserAuthKey.selector, key)), auth
    );

    AuthKey[] storage keys = users[userIdentifier].authKeys;
    uint256 newIndex = keys.length;
    keys.push(key);
    emit UserAuthKeyAdded(userIdentifier, newIndex, key);
  }

  /// @notice Removes the authorization key at `keyIndex` via swap-and-pop. Cannot remove the last
  ///         key (the user must always retain at least one). Authorized by an existing key, which
  ///         may be the one being removed.
  function removeUserAuthKey(
    bytes32 userIdentifier,
    uint256 keyIndexToRemove,
    uint256 signatureKeyIndex,
    uint256 nonce,
    uint256 deadline,
    WebAuthn.WebAuthnAuth calldata auth
  ) external {
    User storage user = users[userIdentifier];
    if (user.nameHash == bytes32(0)) revert UserNotFound();

    AuthKey[] storage keys = user.authKeys;
    if (keyIndexToRemove >= keys.length) revert AuthKeyIndexOutOfBounds();
    if (keys.length == 1) revert EmptyAuthKeys();

    R1Point memory keyToRemove = keys[keyIndexToRemove].key;
    _verifyOperationAuthorizedByUser(
      userIdentifier,
      signatureKeyIndex,
      nonce,
      deadline,
      keccak256(abi.encode(this.removeUserAuthKey.selector, keyIndexToRemove, keyToRemove)),
      auth
    );

    uint256 lastIndex = keys.length - 1;
    emit UserAuthKeyRemoved(userIdentifier, keyIndexToRemove);
    if (keyIndexToRemove != lastIndex) {
      keys[keyIndexToRemove] = keys[lastIndex];
      emit UserAuthKeyMoved(userIdentifier, lastIndex, keyIndexToRemove);
    }
    keys.pop();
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

    if (resolver.subsidyManager == address(0)) {
      revert EmptySubsidyManager();
    }

    resolvers[msg.sender] = resolver;

    emit ResolverSignup(msg.sender);
    emit ResolverURLChange(msg.sender, "", resolver.url);
    emit ResolverDepositPoolChange(msg.sender, IDepositPool(address(0)), resolver.depositPool);
    emit ResolverSubsidyManagerChange(msg.sender, address(0), resolver.subsidyManager);
    emit ResolverStealthPublicKeyChange(msg.sender, K1Point(0, 0), resolver.stealthPublicKey);
  }

  function getResolver(address resolver) external view returns (Resolver memory) {
    return resolvers[resolver];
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

  /// @notice Updates the calling resolver's subsidy manager.
  function updateResolverSubsidyManager(address subsidyManager) external onlyRegisteredResolver {
    if (subsidyManager == address(0)) {
      revert EmptySubsidyManager();
    }

    Resolver storage resolver = resolvers[msg.sender];
    emit ResolverSubsidyManagerChange(msg.sender, resolver.subsidyManager, subsidyManager);
    resolver.subsidyManager = subsidyManager;
  }

  /// @notice Updates the calling resolver's stealth-derivation public key.
  function updateResolverStealthPublicKey(K1Point calldata stealthPublicKey) external onlyRegisteredResolver {
    Resolver storage resolver = resolvers[msg.sender];
    emit ResolverStealthPublicKeyChange(msg.sender, resolver.stealthPublicKey, stealthPublicKey);
    resolver.stealthPublicKey = stealthPublicKey;
  }
}
