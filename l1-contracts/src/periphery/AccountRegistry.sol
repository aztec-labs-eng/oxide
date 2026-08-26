// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IExtendedResolver} from "./interfaces/IExtendedResolver.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {SupportsInterface} from "./SupportsInterface.sol";
import {DepositSIPA} from "./DepositSIPA.sol";
import {RegistrationSIPA} from "./RegistrationSIPA.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";
import {IAccountRegistry, DomainAuth} from "./interfaces/IAccountRegistry.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Errors} from "@periphery/Errors.sol";

contract AccountRegistry is IAccountRegistry, IExtendedResolver, SupportsInterface, EIP712 {
  // ---------------------------------------------------------------------------
  // Errors
  // ---------------------------------------------------------------------------

  /// @notice EIP-3668: directs the client to the CCIP gateway URL stored in the user's resolver-operator record, then
  ///         back to `resolveWithProof`.
  error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);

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
  /// @dev Number of public inputs the resolver circuit exposes.
  uint256 private constant PUBLIC_INPUTS_LENGTH = 12;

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
    address resolverOperator;
  }

  struct ResolverOperator {
    K1Point publicKey;
    bytes32 l2Address; // L2 account the resolver operator broadcasts SIPA notes from
    string url; // CCIP gateway URL of the operator's resolver service
    IDepositPool depositPool;
    IDepositFeeStore depositFeeStore;
  }

  /// @dev Decoded form of the resolver circuit's public-inputs vector.
  struct ResolutionPublicInputs {
    bytes32 recipientCommitment;
    bytes32 sharedSecretSalt;
    K1Point userPublicKey;
    bytes32 userL2Address;
    K1Point resolverPublicKey;
    uint32 day;
  }

  // `DomainAuth` is declared in `IAccountRegistry.sol` so the registration path can reference it without importing
  // this contract (which would form a library-linking cycle). `SignedTerms` lives in `IRegistrationController.sol`.

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  mapping(address => User) public users; // account address => User
  mapping(bytes32 => address) public userByNameHash; // nameHash => account address
  mapping(address => ResolverOperator) public resolverOperators;
  address[] private resolverOperatorAddresses;
  // Domain-owner authorization nonces
  mapping(uint256 => bool) public usedDomainOwnerNonces;

  IVerifier public immutable verifier;
  /// @notice Address whose secp256k1 signature gates every name-hash claim (signup + name change); the controller
  ///         reads it as the signer of registration terms and the curator of the beneficiary allowlist.
  address public override domainOwner;
  /// @notice The deposit-intent logic contract; a CCIP-resolved plain deposit clones this.
  address public immutable depositSIPAImplementation;
  /// @notice The registration-intent logic contract; a registration SIPA clones this and settles against
  ///         `RegistrationController`, which re-derives the clone address against this implementation to
  ///         authenticate it.
  address public immutable override registrationSIPAImplementation;
  /// @notice Intent implementations this registry blesses. Only a clone of a blessed implementation may be deployed
  ///         here or pass `isRegistrySIPA` — the gate the deposit-subsidy farm protection relies on, since an
  ///         unaudited implementation could sweep more cheaply than the modeled gas floor. Add-only via governance.
  mapping(address implementation => bool) public isSIPAImplementation;
  address[] private sipaImplementations;

  /// @notice The 4337 account factory whose `predictAccountAddress` maps a bootstrap key to its owner account. This
  ///         is the existing, ClaimFPC-pinned factory injected at deploy — never a fresh one, which would move every
  ///         account address. Typed as the leaf `IOxideAccountFactory` so the registry does not pull the factory's
  ///         WebAuthn dependency into the coverage compile (see the interface).
  IOxideAccountFactory public immutable FACTORY;
  /// @notice The blessed payment-policy contract: the only caller `writeRegistration` accepts. Set post-deploy (the
  ///         terms contract binds this registry in its own constructor) and swappable by the domain owner to roll the
  ///         fee schedule without redeploying the registry or re-pinning names.
  address public override registrationController;

  event RegistrationControllerSet(address indexed oldTerms, address indexed newTerms);
  event SIPAImplementationAdded(address indexed implementation);

  constructor(IVerifier _verifier, address _domainOwner, IOxideAccountFactory _factory)
    EIP712("Oxide AccountRegistry", "1")
  {
    require(address(_factory) != address(0), Errors.AccountRegistry__ZeroFactory());
    verifier = _verifier;
    domainOwner = _domainOwner;
    depositSIPAImplementation = address(new DepositSIPA());
    registrationSIPAImplementation = address(new RegistrationSIPA());
    _addSIPAImplementation(depositSIPAImplementation);
    _addSIPAImplementation(registrationSIPAImplementation);
    FACTORY = _factory;
  }

  function supportsInterface(bytes4 interfaceID) public pure override returns (bool) {
    return interfaceID == type(IExtendedResolver).interfaceId || super.supportsInterface(interfaceID);
  }

  function transferDomainOwnership(address newDomainOwner) external {
    if (msg.sender != domainOwner) revert Errors.AccountRegistry__NotDomainOwner();
    domainOwner = newDomainOwner;
  }

  /// @notice Bless the `RegistrationController` whose `writeRegistration` calls this registry accepts. Domain-owner
  ///         gated and settable: rolling the fee schedule is a new controller deploy plus a re-point here, and it is
  ///         trusted operator config (a settable slot mirrors the SIPA-implementation bless).
  function setRegistrationController(address terms) external {
    if (msg.sender != domainOwner) revert Errors.AccountRegistry__NotDomainOwner();
    require(terms != address(0), Errors.AccountRegistry__ZeroRegistrationController());
    emit RegistrationControllerSet(registrationController, terms);
    registrationController = terms;
  }

  // ---------------------------------------------------------------------------
  // SIPA implementation allowlist
  // ---------------------------------------------------------------------------

  /// @notice Bless an intent implementation so its clones may be deployed and authenticated here. Domain-owner gated
  ///         and add-only: a SIPA address commits to its implementation and the farm protection trusts the blessed
  ///         set, so an entry is never removed. A new intent ships its `XxxSIPA` and is added here.
  function addSIPAImplementation(address implementation) external {
    if (msg.sender != domainOwner) revert Errors.AccountRegistry__NotDomainOwner();
    _addSIPAImplementation(implementation);
  }

  function _addSIPAImplementation(address implementation) internal {
    require(implementation != address(0), Errors.AccountRegistry__ZeroSIPAImplementation());
    if (isSIPAImplementation[implementation]) return;
    isSIPAImplementation[implementation] = true;
    sipaImplementations.push(implementation);
    emit SIPAImplementationAdded(implementation);
  }

  /// @notice True when `caller` is a SIPA clone this registry deployed of a blessed implementation. The Pool gates
  ///         `relayedDeposit` on this so only a genuine registry SIPA can trigger a deposit subsidy. The check
  ///         re-derives the caller's address from its own code and args: a byte-identical clone from another deployer
  ///         lands elsewhere, so the caller cannot fake it.
  function isRegistrySIPA(address caller) public view returns (bool) {
    uint256 codeLength = caller.code.length;
    if (codeLength < 45 || codeLength > 24_576) return false;
    bytes memory cloneArgs = Clones.fetchCloneArgs(caller);
    uint256 count = sipaImplementations.length;
    for (uint256 i = 0; i < count; i++) {
      if (
        caller
          == Clones.predictDeterministicAddressWithImmutableArgs(
            sipaImplementations[i], cloneArgs, bytes32(0), address(this)
          )
      ) {
        return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // CCIP resolution (ENSIP-10 + EIP-3668)
  // ---------------------------------------------------------------------------

  /// @dev Loads the user and resolver-operator records backing `nameHash`, reverting if the name is not
  ///      registered, the user's resolver operator has no record, or the operator's deposit pool serves a
  ///      different rollup version than the user.
  function _loadResolutionRecords(bytes32 nameHash)
    internal
    view
    returns (User storage user, ResolverOperator storage resolverOperator)
  {
    user = users[userByNameHash[nameHash]];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();

    resolverOperator = resolverOperators[user.resolverOperator];
    if (bytes(resolverOperator.url).length == 0) {
      revert Errors.AccountRegistry__ResolverOperatorNotFound(user.resolverOperator);
    }

    uint256 resolverOperatorVersion = resolverOperator.depositPool.rollupVersion();
    if (resolverOperatorVersion != user.rollupVersion) {
      revert Errors.AccountRegistry__RollupVersionMismatch(resolverOperatorVersion, user.rollupVersion);
    }
  }

  /// @inheritdoc IExtendedResolver
  function resolve(bytes calldata name, bytes calldata data) external view override returns (bytes memory) {
    bytes32 nameHash = _extractNameHash(data);
    (, ResolverOperator storage resolverOperator) = _loadResolutionRecords(nameHash);

    string[] memory urls = new string[](1);
    urls[0] = resolverOperator.url;

    bytes memory callData = abi.encodeWithSelector(AccountRegistry.resolve.selector, name, data);
    revert OffchainLookup(address(this), urls, callData, this.resolveWithProof.selector, abi.encode(nameHash));
  }

  /// @dev Extracts the ENS namehash (`node`) from an ENSIP-10 inner resolution call. `data` is the
  ///      ABI-encoded call to the underlying resolver function, where `node` is always the first
  ///      argument: `selector (4 bytes) ++ abi.encode(bytes32 node, ...)`. We only answer
  ///      `addr(bytes32)`, so any other selector reverts.
  function _extractNameHash(bytes calldata data) internal pure returns (bytes32) {
    if (data.length != 36) revert Errors.AccountRegistry__MalformedResolveData();
    // casting to 'bytes4' is safe because we only want the leading function selector and the
    // length check above guarantees at least 4 bytes are present.
    // forge-lint: disable-next-line(unsafe-typecast)
    bytes4 selector = bytes4(data);
    if (selector != ADDR_SELECTOR) revert Errors.AccountRegistry__UnsupportedResolverFunction(selector);
    return bytes32(data[4:36]);
  }

  /// @notice EIP-3668 callback: verify the resolver's proof and return the SIPA.
  function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
    bytes32 nameHash = abi.decode(extraData, (bytes32));
    (User storage user, ResolverOperator storage resolverOperator) = _loadResolutionRecords(nameHash);

    (bytes memory proof, bytes32[] memory publicInputs, address expectedSIPA) =
      abi.decode(response, (bytes, bytes32[], address));
    if (!verifier.verify(proof, publicInputs)) revert Errors.AccountRegistry__InvalidProof();

    ResolutionPublicInputs memory resolution = _deserializePublicInputs(publicInputs);

    // Accept any day index spanned by [block.timestamp - grace, block.timestamp + grace]. Away from a
    // boundary that is a single day; within `DAY_BOUNDARY_GRACE` of midnight it spans two adjacent days.
    uint256 earliestDay = (block.timestamp - DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    uint256 latestDay = (block.timestamp + DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    if (resolution.day < earliestDay || resolution.day > latestDay) {
      // forge-lint: disable-next-line(unsafe-typecast)
      revert Errors.AccountRegistry__StaleProof(resolution.day, uint32(block.timestamp / SECONDS_PER_DAY));
    }

    // Values used as public inputs must match the ones stored in registry.
    if (!_samePoint(resolution.userPublicKey, user.publicKey) || resolution.userL2Address != user.l2Address) {
      revert Errors.AccountRegistry__UserRecordMismatch();
    }
    if (!_samePoint(resolution.resolverPublicKey, resolverOperator.publicKey)) {
      revert Errors.AccountRegistry__ResolverOperatorRecordMismatch();
    }

    address sipa = SIPAFactory.computeSIPA(
      depositSIPAImplementation,
      // A deposit intent commits to its recipient: intentHash = keccak256(abi.encode(recipientCommitment)).
      keccak256(abi.encode(resolution.recipientCommitment)),
      _deriveRecoveryAddress(user.publicKey, uint256(resolution.sharedSecretSalt)),
      user.rollupVersion,
      address(resolverOperator.depositPool),
      address(resolverOperator.depositFeeStore),
      // CCIP resolutions always produce resweepable SIPAs: Non-resweepable SIPAs are only for self-broadcast payment
      // links, whose contract consumes exactly one.
      true
    );

    // Assert the SIPA derived here matches the one returned by the resolver, to prevent returning a SIPA the
    // resolver isn't watching. This could happen if the deposit pool or deposit fee store were updated in the
    // AccountRegistry between the resolver's response and this resolution.
    if (sipa != expectedSIPA) revert Errors.AccountRegistry__SIPAMismatch(expectedSIPA, sipa);

    return abi.encode(sipa);
  }

  function _deserializePublicInputs(bytes32[] memory publicInputs)
    internal
    pure
    returns (ResolutionPublicInputs memory resolution)
  {
    assert(publicInputs.length == PUBLIC_INPUTS_LENGTH);

    resolution.recipientCommitment = publicInputs[0];
    resolution.sharedSecretSalt = publicInputs[1];
    resolution.userPublicKey = _deserializeK1Point(publicInputs, 2);
    resolution.userL2Address = publicInputs[6];
    resolution.resolverPublicKey = _deserializeK1Point(publicInputs, 7);
    // casting to 'uint32' is safe because the circuit constrains `day` to a u32.
    resolution.day = uint32(uint256(publicInputs[11]));
  }

  function _samePoint(K1Point memory a, K1Point memory b) internal pure returns (bool) {
    return a.x == b.x && a.y == b.y;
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

  /// @notice Derives the SIPA recovery address `address(pk + salt * G)` for the cost of a single `ecrecover`
  ///         precompile call, via the "ecrecover-as-ecmul" trick:
  ///         https://ethresear.ch/t/you-can-kinda-abuse-ecrecover-to-do-ecmul-in-secp256k1-today/2384
  /// @dev `ecrecover(z, v, r, s)` returns `address(r^-1 * (s*R - z*G))` where `R` is the curve point with
  ///      x-coordinate `r` and y-parity given by `v`. Passing `r = s = pk.x` and `v = 27 + (pk.y & 1)` makes
  ///      `R = pk`, and `z = -salt*pk.x mod N` collapses the expression to
  ///      `pk.x^-1 * (pk.x*pk + salt*pk.x*G) = pk + salt*G`. The trick's preconditions (`0 < pk.x < N`, `pk` on
  ///      curve) are enforced by `_isValidPublicKey`.
  function _deriveRecoveryAddress(K1Point memory pk, uint256 salt) internal pure returns (address) {
    uint8 v = uint8(27 + (pk.y & 1));
    bytes32 r = bytes32(pk.x);
    return ecrecover(bytes32(SECP256K1_N - mulmod(salt, pk.x, SECP256K1_N)), v, r, r);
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

  function predictSIPA(
    address implementation,
    bytes32 intentHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore,
    bool resweepable
  ) external view returns (address) {
    return SIPAFactory.computeSIPA(
      implementation, intentHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable
    );
  }

  /// @notice Deploy a SIPA clone of a blessed `implementation`. Gated to the blessed set so an unaudited
  ///         implementation cannot be cloned here and used to farm the deposit subsidy.
  function deploySIPAContract(
    address implementation,
    bytes32 intentHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore,
    bool resweepable
  ) external returns (address) {
    require(isSIPAImplementation[implementation], Errors.AccountRegistry__NotSIPAImplementation(implementation));
    return SIPAFactory.deploy(
      implementation, intentHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable
    );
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
  ///      this exact field order. Carrying the routing keys (`publicKey`, `l2Address`, `resolverOperator`) lets the name
  ///      resolve for inbound payments the instant it is written, with no follow-up L1 writes. `beneficiaryId` and
  ///      `recipientCommitment` are payment-routing fields `RegistrationController` reads (the fee beneficiary and the
  /// L2 remainder recipient); the registry decodes the whole record for one shared layout but writes only the
  ///      routing keys.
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

  /// @dev Writes the record and mirror index, and emits the same field-level creation events as `userSignup`.
  function _writeRegistration(RegistrationRecord memory r) internal {
    users[r.owner] = User({
      nameHash: r.nameHash,
      l2Address: r.l2Address,
      rollupVersion: r.rollupVersion,
      publicKey: r.publicKey,
      resolverOperator: r.resolverOperator
    });
    userByNameHash[r.nameHash] = r.owner;

    emit UserSignup(r.owner);
    emit UserNameHashChange(r.owner, 0, r.nameHash);
    emit UserL2AddressChange(r.owner, 0, r.l2Address, 0, r.rollupVersion);
    emit UserPublicKeyChange(r.owner, K1Point(0, 0), r.publicKey);
    emit UserResolverOperatorChange(r.owner, address(0), r.resolverOperator);
  }

  /// @notice Creates the caller's user record. The caller is the account address that owns it; the
  ///         domain owner must have authorized the name hash for that address.
  function userSignup(User calldata user, DomainAuth calldata domainAuth) external {
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__EmptyNameHash();
    if (users[msg.sender].nameHash != bytes32(0)) revert Errors.AccountRegistry__UserAlreadyExists();
    if (userByNameHash[user.nameHash] != address(0)) revert Errors.AccountRegistry__NameHashAlreadyRegistered();
    _isValidPublicKey(user.publicKey);

    _consumeDomainAuth(user.nameHash, msg.sender, domainAuth);

    users[msg.sender] = user;
    userByNameHash[user.nameHash] = msg.sender;

    emit UserSignup(msg.sender);
    emit UserNameHashChange(msg.sender, 0, user.nameHash);
    emit UserL2AddressChange(msg.sender, 0, user.l2Address, 0, user.rollupVersion);
    emit UserPublicKeyChange(msg.sender, K1Point(0, 0), user.publicKey);
    emit UserResolverOperatorChange(msg.sender, address(0), user.resolverOperator);
  }

  function getUser(address userAddress) external view returns (User memory) {
    return users[userAddress];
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
}
