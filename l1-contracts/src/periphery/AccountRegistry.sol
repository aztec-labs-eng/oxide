// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";
import {IAccountRegistry, DomainAuth} from "./interfaces/IAccountRegistry.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Errors} from "@periphery/Errors.sol";

contract AccountRegistry is IAccountRegistry, EIP712 {
  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------
  // Granular, field-level change events: every mutation to a user/resolver-operator record emits the
  // affected field's old and new value, so the full record can be reconstructed from
  // logs alone. At creation the "old" value is the zero value for that field.

  event UserSignup(address indexed userAddress);
  event NameClaimed(
    address indexed userAddress, bytes32 indexed nameHash, uint256 nonce, uint256 deadline, bytes signature
  );
  event UserNameHashChange(address indexed userAddress, bytes32 oldNameHash, bytes32 newNameHash);
  event UserL2AddressChange(
    address indexed userAddress,
    bytes32 oldL2Address,
    bytes32 newL2Address,
    uint256 oldRollupVersion,
    uint256 newRollupVersion
  );

  event UserPublicKeyChange(address indexed userAddress, K1Point oldPublicKey, K1Point newPublicKey);
  event UserResolverOperatorChange(
    address indexed userAddress, address oldResolverOperator, address newResolverOperator
  );
  event UserSIPAResolverChange(address indexed userAddress, address oldSIPAResolver, address newSIPAResolver);

  // Resolver-operator records are keyed by the operator's own address (`msg.sender`); same granular,
  // field-level change convention as the user events above.

  event ResolverOperatorSignup(address indexed resolverOperator);
  event ResolverOperatorL2AddressChange(address indexed resolverOperator, bytes32 oldL2Address, bytes32 newL2Address);
  event ResolverOperatorURLChange(address indexed resolverOperator, string oldUrl, string newUrl);
  event ResolverOperatorDepositPoolChange(
    address indexed resolverOperator, IDepositPool oldDepositPool, IDepositPool newDepositPool
  );
  event ResolverOperatorDepositFeeStoreChange(
    address indexed resolverOperator, IDepositFeeStore oldDepositFeeStore, IDepositFeeStore newDepositFeeStore
  );
  event ResolverOperatorPublicKeyChange(address indexed resolverOperator, K1Point oldPublicKey, K1Point newPublicKey);

  event SIPAResolverAdded(address sipaResolver);
  event DefaultSIPAResolverChange(address oldDefaultSIPAResolver, address newDefaultSIPAResolver);

  event RegistrationControllerSet(address indexed oldTerms, address indexed newTerms);

  // ---------------------------------------------------------------------------
  // Types and constants
  // ---------------------------------------------------------------------------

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
    address resolverOperator; // which gateway operator serves this user (keys the ResolverOperator record)
    address sipaResolver; // resolution module for this user; always set (zero at signup is filled with the default)
  }

  struct ResolverOperator {
    K1Point publicKey;
    bytes32 l2Address; // L2 account the resolver operator broadcasts SIPA notes from
    string url; // CCIP gateway URL of the operator's resolver service
    IDepositPool depositPool;
    IDepositFeeStore depositFeeStore;
  }

  // `DomainAuth` is declared in `IAccountRegistry.sol` so the registration path can reference it without importing
  // this contract. `SignedTerms` lives in `IRegistrationController.sol`.

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  mapping(address => User) public users; // account address => User
  mapping(bytes32 => address) public userByNameHash; // nameHash => account address
  mapping(address => ResolverOperator) public resolverOperators;
  address[] private resolverOperatorAddresses;
  // Domain-owner authorization nonces
  mapping(uint256 => bool) public usedDomainOwnerNonces;

  /// @notice Address whose secp256k1 signature gates every name-hash claim (signup + name change); the controller
  ///         reads it as the signer of registration terms and the curator of the beneficiary allowlist.
  address public override domainOwner;
  /// @notice Every resolution module ever added, append-only: no code path removes an entry, so a module an
  ///         existing user depends on can never be invalidated by an operator upgrade.
  address[] private sipaResolvers;
  /// @notice Membership in `sipaResolvers`. Once true, true forever — clients and gateways may cache a positive
  ///         result indefinitely.
  mapping(address => bool) public isSIPAResolver;
  /// @notice The resolution module stamped into new user records (signup and registration) — the only mutable
  ///         resolution state here, and constrained to `sipaResolvers` members. Moving it points new users at a
  ///         new circuit or policy; existing records keep the module they were stamped with until the user moves
  ///         themselves via `updateUserSIPAResolver`.
  address public defaultSIPAResolver;

  /// @notice The 4337 account factory whose `predictAccountAddress` maps a bootstrap key to its owner account. This
  ///         is the existing, ClaimFPC-pinned factory injected at deploy — never a fresh one, which would move every
  ///         account address. Typed as the leaf `IOxideAccountFactory` so the registry does not pull the factory's
  ///         WebAuthn dependency into the coverage compile (see the interface).
  IOxideAccountFactory public immutable FACTORY;
  /// @notice The blessed payment-policy contract: the only caller `writeRegistration` accepts. Set post-deploy (the
  ///         terms contract binds this registry in its own constructor) and swappable by the domain owner to roll the
  ///         fee schedule without redeploying the registry or re-pinning names.
  address public override registrationController;

  constructor(address _domainOwner, IOxideAccountFactory _factory) EIP712("Oxide AccountRegistry", "1") {
    require(address(_factory) != address(0), Errors.AccountRegistry__ZeroFactory());
    domainOwner = _domainOwner;
    FACTORY = _factory;
  }

  function transferDomainOwnership(address newDomainOwner) external {
    if (msg.sender != domainOwner) revert Errors.AccountRegistry__NotDomainOwner();
    domainOwner = newDomainOwner;
  }

  /// @notice Bless the `RegistrationController` whose `writeRegistration` calls this registry accepts. Domain-owner
  ///         gated and settable: rolling the fee schedule is a new controller deploy plus a re-point here, and it is
  ///         trusted operator config (a settable slot mirrors the resolver-module bless).
  function setRegistrationController(address terms) external {
    if (msg.sender != domainOwner) revert Errors.AccountRegistry__NotDomainOwner();
    require(terms != address(0), Errors.AccountRegistry__ZeroRegistrationController());
    emit RegistrationControllerSet(registrationController, terms);
    registrationController = terms;
  }

  // ---------------------------------------------------------------------------
  // SIPA resolver modules
  // ---------------------------------------------------------------------------

  /// @notice Appends `sipaResolver` to the module list and makes it the default. Append-only: previously added
  ///         modules stay listed and functional (they are stateless), so clients pinned to one keep resolving.
  /// @dev While `domainOwner` is the hot NameClaim signing key (it cannot be a multisig yet — `_consumeDomainAuth`
  ///      only accepts plain EOA signatures, and that key signs every signup), the module list and default are
  ///      guarded by a hot service key: its compromise can add a malicious module and stamp it into new signups
  ///      (existing user records are unaffected — only the user moves their own record).
  ///      TODO(benesjan): split NameClaim signing off `domainOwner` (RegistrationController) so the role — and this
  ///      gate — can move to the cold multisig before the split ships to an environment with real funds.
  function addSIPAResolver(address sipaResolver) external {
    if (msg.sender != domainOwner) revert Errors.AccountRegistry__NotDomainOwner();
    if (isSIPAResolver[sipaResolver]) revert Errors.AccountRegistry__SIPAResolverAlreadyAdded(sipaResolver);
    isSIPAResolver[sipaResolver] = true;
    sipaResolvers.push(sipaResolver);
    emit SIPAResolverAdded(sipaResolver);
    emit DefaultSIPAResolverChange(defaultSIPAResolver, sipaResolver);
    defaultSIPAResolver = sipaResolver;
  }

  /// @notice Moves the default to an already-listed module — rollback without delisting anything.
  function setDefaultSIPAResolver(address sipaResolver) external {
    if (msg.sender != domainOwner) revert Errors.AccountRegistry__NotDomainOwner();
    if (!isSIPAResolver[sipaResolver]) revert Errors.AccountRegistry__UnknownSIPAResolver(sipaResolver);
    emit DefaultSIPAResolverChange(defaultSIPAResolver, sipaResolver);
    defaultSIPAResolver = sipaResolver;
  }

  function getSIPAResolvers() external view returns (address[] memory) {
    return sipaResolvers;
  }

  // ---------------------------------------------------------------------------
  // User entry management
  // ---------------------------------------------------------------------------

  /// @dev Verifies `domainAuth` is a live, unused domain-owner authorization of `nameHash` for
  ///      `userAddress`, then burns its nonce. Gates every name-hash claim (signup and name change).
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

  // ---------------------------------------------------------------------------
  // Registration by deposit
  // ---------------------------------------------------------------------------

  /// @dev The full record a registration SIPA commits to as its `intentHash`, ABI-encoded as `registrationData` in
  ///      this exact field order. Carrying the routing keys (`publicKey`, `l2Address`, `resolverOperator`) lets the
  ///      name resolve for inbound payments the instant it is written, with no follow-up L1 writes. `beneficiaryId`
  ///      and `recipientCommitment` are payment-routing fields `RegistrationController` reads (the fee beneficiary
  ///      and the L2 remainder recipient); the registry decodes the whole record for one shared layout but writes
  ///      only the routing keys.
  struct RegistrationRecord {
    bytes32 nameHash;
    address owner;
    K1Point publicKey;
    bytes32 l2Address;
    address resolverOperator;
    uint256 rollupVersion;
    uint256 beneficiaryId;
    bytes32 recipientCommitment;
  }

  /// @notice Persist a registration from the blessed `RegistrationController`. Verifies consent, consumes the
  ///         NameClaim, writes the whole record so the name resolves immediately, and deploys the owner's 4337
  ///         account. Payment policy (fee token, floor, beneficiary, signed terms) is enforced by the controller
  ///         before this call, and it authenticates the funded SIPA, so the only caller check here is
  ///         `msg.sender == registrationController`. Moves no tokens: the SIPA base transfers the fee and bridges
  ///         the remainder from the routing the controller returns.
  function writeRegistration(
    bytes calldata registrationData,
    bytes calldata consentSig,
    DomainAuth calldata domainAuth
  ) external override {
    // 1. Only the blessed terms contract may write a registration; it has already authenticated the funded SIPA and
    //    enforced the payment policy.
    require(msg.sender == registrationController, Errors.AccountRegistry__CallerNotRegistrationController(msg.sender));

    RegistrationRecord memory r = abi.decode(registrationData, (RegistrationRecord));
    require(r.nameHash != bytes32(0), Errors.AccountRegistry__EmptyNameHash());

    // 2. consentSig binds the full record, the chain, and this registry, and recovers to a bootstrap key whose
    //    predicted account is the record's owner. The recovered key is reused to deploy that account in step 6.
    address bootstrapKey = ECDSA.recover(_consentDigest(registrationData), consentSig);
    address ownerAccount = FACTORY.predictAccountAddress(bootstrapKey);
    require(ownerAccount == r.owner, Errors.AccountRegistry__InvalidConsent(ownerAccount, r.owner));

    // 3. The claim consumed in step 4 binds (nameHash, owner), so a claim for another name cannot register this one.
    //    The name must be free here and the owner must not already hold a record.
    require(userByNameHash[r.nameHash] == address(0), Errors.AccountRegistry__NameHashAlreadyRegistered());
    require(users[r.owner].nameHash == bytes32(0), Errors.AccountRegistry__UserAlreadyExists());
    _isValidPublicKey(r.publicKey);

    // 4. Consume the claim: deadline, nonce burn, domain-owner signature, and the NameClaimed event, on-chain forever.
    _consumeDomainAuth(r.nameHash, r.owner, domainAuth);

    // 5. Write the whole record from the signed payload.
    _writeRegistration(r);

    // 6. Deploy the owner's 4337 account if it has none yet, so it is live for its XMTP binding and later ops. The
    //    factory is idempotent, but the code check skips the external call for an already-deployed account.
    if (r.owner.code.length == 0) {
      FACTORY.deploy(bootstrapKey);
    }
  }

  /// @dev The consent digest: `keccak256(registrationData, chainId, registryAddress)`. Binding the chain and this
  ///      registry stops a consent signature from being replayed against another chain or registry.
  function _consentDigest(bytes calldata registrationData) internal view returns (bytes32) {
    return keccak256(abi.encode(registrationData, block.chainid, address(this)));
  }

  /// @dev Writes the record and mirror index, and emits the same field-level creation events as `userSignup`. The
  ///      record carries no `sipaResolver`: a registered user is stamped with the current default resolution module
  ///      and may move to another through `updateUserSIPAResolver`.
  function _writeRegistration(RegistrationRecord memory r) internal {
    address sipaResolver = defaultSIPAResolver;
    require(sipaResolver != address(0), Errors.AccountRegistry__ZeroSIPAResolver());
    users[r.owner] = User({
      nameHash: r.nameHash,
      l2Address: r.l2Address,
      rollupVersion: r.rollupVersion,
      publicKey: r.publicKey,
      resolverOperator: r.resolverOperator,
      sipaResolver: sipaResolver
    });
    userByNameHash[r.nameHash] = r.owner;

    emit UserSignup(r.owner);
    emit UserNameHashChange(r.owner, 0, r.nameHash);
    emit UserL2AddressChange(r.owner, 0, r.l2Address, 0, r.rollupVersion);
    emit UserPublicKeyChange(r.owner, K1Point(0, 0), r.publicKey);
    emit UserResolverOperatorChange(r.owner, address(0), r.resolverOperator);
    emit UserSIPAResolverChange(r.owner, address(0), sipaResolver);
  }

  /// @notice Creates the caller's user record. The caller is the account address that owns it; the
  ///         domain owner must have authorized the name hash for that address. A zero `sipaResolver` in the
  ///         struct is filled with the current `defaultSIPAResolver`, so the stored record always names a
  ///         concrete resolution module.
  function userSignup(User calldata user, DomainAuth calldata domainAuth) external {
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__EmptyNameHash();
    if (users[msg.sender].nameHash != bytes32(0)) revert Errors.AccountRegistry__UserAlreadyExists();
    if (userByNameHash[user.nameHash] != address(0)) revert Errors.AccountRegistry__NameHashAlreadyRegistered();
    _isValidPublicKey(user.publicKey);

    address sipaResolver = user.sipaResolver == address(0) ? defaultSIPAResolver : user.sipaResolver;
    require(sipaResolver != address(0), Errors.AccountRegistry__ZeroSIPAResolver());

    _consumeDomainAuth(user.nameHash, msg.sender, domainAuth);

    users[msg.sender] = user;
    users[msg.sender].sipaResolver = sipaResolver;
    userByNameHash[user.nameHash] = msg.sender;

    emit UserSignup(msg.sender);
    emit UserNameHashChange(msg.sender, 0, user.nameHash);
    emit UserL2AddressChange(msg.sender, 0, user.l2Address, 0, user.rollupVersion);
    emit UserPublicKeyChange(msg.sender, K1Point(0, 0), user.publicKey);
    emit UserResolverOperatorChange(msg.sender, address(0), user.resolverOperator);
    emit UserSIPAResolverChange(msg.sender, address(0), sipaResolver);
  }

  function getUser(address userAddress) external view returns (User memory) {
    return users[userAddress];
  }

  /// @notice The user record backing `nameHash` together with the address that owns it. Deliberately dumb — no
  ///         URL-empty or rollup-version checks: those are resolution policy and live in the `SIPAResolver`
  ///         module, so a policy change never touches the registry.
  function getUserByNameHash(bytes32 nameHash) external view returns (address userAddress, User memory user) {
    userAddress = userByNameHash[nameHash];
    user = users[userAddress];
  }

  /// @notice Updates the caller's L2 address and rollup version (they move in tandem).
  function updateUserL2Address(bytes32 l2Address, uint256 rollupVersion) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();
    emit UserL2AddressChange(msg.sender, user.l2Address, l2Address, user.rollupVersion, rollupVersion);
    user.l2Address = l2Address;
    user.rollupVersion = rollupVersion;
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

    emit UserNameHashChange(msg.sender, oldNameHash, nameHash);
    user.nameHash = nameHash;
  }

  /// @notice Updates the caller's public key.
  function updateUserPublicKey(K1Point calldata publicKey) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();
    _isValidPublicKey(publicKey);
    emit UserPublicKeyChange(msg.sender, user.publicKey, publicKey);
    user.publicKey = publicKey;
  }

  /// @notice Updates the caller's resolver operator.
  function updateUserResolverOperator(address resolverOperator) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();
    emit UserResolverOperatorChange(msg.sender, user.resolverOperator, resolverOperator);
    user.resolverOperator = resolverOperator;
  }

  /// @notice Updates the caller's resolution module. Unrestricted beyond non-zero — the user's choice is
  ///         arbitrary; only the operator's module list is append-only.
  function updateUserSIPAResolver(address sipaResolver) external {
    require(sipaResolver != address(0), Errors.AccountRegistry__ZeroSIPAResolver());
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();
    emit UserSIPAResolverChange(msg.sender, user.sipaResolver, sipaResolver);
    user.sipaResolver = sipaResolver;
  }

  // ---------------------------------------------------------------------------
  // Resolver-operator entry management
  // ---------------------------------------------------------------------------

  function resolverOperatorSignup(ResolverOperator calldata resolverOperator) external {
    if (bytes(resolverOperator.url).length == 0) {
      revert Errors.AccountRegistry__EmptyResolverOperatorURL();
    }

    if (bytes(resolverOperators[msg.sender].url).length != 0) {
      revert Errors.AccountRegistry__ResolverOperatorAlreadyExists(msg.sender);
    }

    if (address(resolverOperator.depositPool) == address(0)) {
      revert Errors.AccountRegistry__EmptyDepositPool();
    }

    if (address(resolverOperator.depositFeeStore) == address(0)) {
      revert Errors.AccountRegistry__EmptyDepositFeeStore();
    }

    if (resolverOperator.l2Address == bytes32(0)) {
      revert Errors.AccountRegistry__EmptyResolverOperatorL2Address();
    }

    _isValidPublicKey(resolverOperator.publicKey);

    resolverOperators[msg.sender] = resolverOperator;
    resolverOperatorAddresses.push(msg.sender);

    emit ResolverOperatorSignup(msg.sender);
    emit ResolverOperatorL2AddressChange(msg.sender, 0, resolverOperator.l2Address);
    emit ResolverOperatorURLChange(msg.sender, "", resolverOperator.url);
    emit ResolverOperatorDepositPoolChange(msg.sender, IDepositPool(address(0)), resolverOperator.depositPool);
    emit ResolverOperatorDepositFeeStoreChange(
      msg.sender, IDepositFeeStore(address(0)), resolverOperator.depositFeeStore
    );
    emit ResolverOperatorPublicKeyChange(msg.sender, K1Point(0, 0), resolverOperator.publicKey);
  }

  function getResolverOperator(address resolverOperator) external view returns (ResolverOperator memory) {
    return resolverOperators[resolverOperator];
  }

  function getResolverOperators() external view returns (address[] memory) {
    return resolverOperatorAddresses;
  }

  /// @dev Resolver-operator records are keyed by `msg.sender`; a non-empty URL marks an existing record
  ///      (every signup sets one). Reverts if the caller has not signed up.
  modifier onlyRegisteredResolverOperator() {
    if (bytes(resolverOperators[msg.sender].url).length == 0) {
      revert Errors.AccountRegistry__ResolverOperatorNotFound(msg.sender);
    }
    _;
  }

  /// @notice Updates the calling resolver operator's gateway URL.
  function updateResolverOperatorURL(string calldata url) external onlyRegisteredResolverOperator {
    if (bytes(url).length == 0) {
      revert Errors.AccountRegistry__EmptyResolverOperatorURL();
    }

    ResolverOperator storage resolverOperator = resolverOperators[msg.sender];
    emit ResolverOperatorURLChange(msg.sender, resolverOperator.url, url);
    resolverOperator.url = url;
  }

  /// @notice Updates the calling resolver operator's L2 broadcasting account.
  function updateResolverOperatorL2Address(bytes32 l2Address) external onlyRegisteredResolverOperator {
    if (l2Address == bytes32(0)) {
      revert Errors.AccountRegistry__EmptyResolverOperatorL2Address();
    }

    ResolverOperator storage resolverOperator = resolverOperators[msg.sender];
    emit ResolverOperatorL2AddressChange(msg.sender, resolverOperator.l2Address, l2Address);
    resolverOperator.l2Address = l2Address;
  }

  /// @notice Updates the calling resolver operator's deposit pool.
  function updateResolverOperatorDepositPool(IDepositPool depositPool) external onlyRegisteredResolverOperator {
    if (address(depositPool) == address(0)) {
      revert Errors.AccountRegistry__EmptyDepositPool();
    }

    ResolverOperator storage resolverOperator = resolverOperators[msg.sender];
    emit ResolverOperatorDepositPoolChange(msg.sender, resolverOperator.depositPool, depositPool);
    resolverOperator.depositPool = depositPool;
  }

  /// @notice Updates the calling resolver operator's deposit fee store.
  function updateResolverOperatorDepositFeeStore(IDepositFeeStore depositFeeStore)
    external
    onlyRegisteredResolverOperator
  {
    if (address(depositFeeStore) == address(0)) {
      revert Errors.AccountRegistry__EmptyDepositFeeStore();
    }

    ResolverOperator storage resolverOperator = resolverOperators[msg.sender];
    emit ResolverOperatorDepositFeeStoreChange(msg.sender, resolverOperator.depositFeeStore, depositFeeStore);
    resolverOperator.depositFeeStore = depositFeeStore;
  }

  /// @notice Updates the calling resolver operator's public key.
  function updateResolverOperatorPublicKey(K1Point calldata publicKey) external onlyRegisteredResolverOperator {
    _isValidPublicKey(publicKey);
    ResolverOperator storage resolverOperator = resolverOperators[msg.sender];
    emit ResolverOperatorPublicKeyChange(msg.sender, resolverOperator.publicKey, publicKey);
    resolverOperator.publicKey = publicKey;
  }

  // ---------------------------------------------------------------------------
  // Key validation
  // ---------------------------------------------------------------------------

  /// @dev Validating keys at write time is what lets the resolution module trust records later: the
  ///      ecrecover-as-ecmul preconditions of `SIPAResolver`'s recovery-address derivation (`0 < pk.x < N`,
  ///      `pk` on curve) are enforced here, once, for every stored key.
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
