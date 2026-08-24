// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IExtendedResolver} from "./interfaces/IExtendedResolver.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {SupportsInterface} from "./SupportsInterface.sol";
import {SIPABase} from "./SIPABase.sol";
import {DepositSIPA} from "./DepositSIPA.sol";
import {RegistrationSIPA} from "./RegistrationSIPA.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";
import {DomainAuth, FeeWaiver} from "./interfaces/IAccountRegistry.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Errors} from "@periphery/Errors.sol";

contract AccountRegistry is IExtendedResolver, SupportsInterface, EIP712 {
  using SafeERC20 for IERC20;
  // ---------------------------------------------------------------------------
  // Errors
  // ---------------------------------------------------------------------------

  /// @notice EIP-3668: directs the client to the user's resolver URL, then back to `resolveWithProof`.
  error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------
  // Granular, field-level change events: every mutation to a user/resolver record emits the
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
  event UserResolverChange(address indexed userAddress, address oldResolver, address newResolver);

  // Resolver records are keyed by the resolver's own address (`msg.sender`); same granular,
  // field-level change convention as the user events above.

  event ResolverSignup(address indexed resolver);
  event ResolverL2AddressChange(address indexed resolver, bytes32 oldL2Address, bytes32 newL2Address);
  event ResolverURLChange(address indexed resolver, string oldUrl, string newUrl);
  event ResolverDepositPoolChange(address indexed resolver, IDepositPool oldDepositPool, IDepositPool newDepositPool);
  event ResolverDepositFeeStoreChange(
    address indexed resolver, IDepositFeeStore oldDepositFeeStore, IDepositFeeStore newDepositFeeStore
  );
  event ResolverPublicKeyChange(address indexed resolver, K1Point oldPublicKey, K1Point newPublicKey);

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

  /// @notice EIP-712 type hash for an operator fee waiver. Bound to `(nameHash, owner)` and, through the EIP-712
  ///         domain, to this registry and chain; single-use per `nonce`, live until `deadline`.
  bytes32 private constant FEE_WAIVER_TYPEHASH =
    keccak256("FeeWaiver(bytes32 nameHash,address owner,uint256 nonce,uint256 deadline)");

  struct K1Point {
    uint256 x;
    uint256 y;
  }

  struct User {
    bytes32 nameHash;
    bytes32 l2Address;
    uint256 rollupVersion; // updated in tandem with l2Address
    K1Point publicKey;
    address resolver;
  }

  struct Resolver {
    K1Point publicKey;
    bytes32 l2Address; // L2 account the resolver broadcasts SIPA notes from
    string url;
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

  // `DomainAuth` and `FeeWaiver` are declared in `IAccountRegistry.sol` so a registration SIPA can reference them
  // without importing this contract (which would form a library-linking cycle).

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  mapping(address => User) public users; // account address => User
  mapping(bytes32 => address) public userByNameHash; // nameHash => account address
  mapping(address => Resolver) public resolvers;
  address[] private resolverAddresses;
  // Domain-owner authorization nonces
  mapping(uint256 => bool) public usedDomainOwnerNonces;
  // Fee-waiver nonces, a namespace separate from the domain-owner nonces above.
  mapping(uint256 => bool) public usedWaiverNonces;

  IVerifier public immutable verifier;
  /// @notice Address whose secp256k1 signature gates every name-hash claim (signup + name change) and every fee
  ///         waiver.
  address public domainOwner;
  /// @notice The deposit-intent logic contract; a CCIP-resolved plain deposit clones this.
  address public immutable depositSIPAImplementation;
  /// @notice The registration-intent logic contract; a registration SIPA clones this and calls back into `register`.
  address public immutable registrationSIPAImplementation;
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
  /// @notice The only token a registration deposit may be paid in — the funder's input token (DAI on mainnet), so
  ///         the fee cannot strand in a funder that consumes a different token.
  IERC20 public immutable FEE_TOKEN;
  /// @notice The minimum balance that must remain after the fee to fund the bridge; sized at deploy above the pool's
  ///         deposit fee, so the registration fee never eats what `relayedDeposit` must bridge.
  uint256 public immutable REGISTRATION_MIN;
  /// @notice The fee a paid registration sends to the selected beneficiary.
  uint256 public immutable REGISTRATION_FEE;

  /// @notice Operator-curated allowlist of fee beneficiaries (the FPC funders), keyed by an incrementing id. Each
  ///         registration selects one by the `beneficiaryId` in its signed record, and the fee transfers straight to
  ///         it. Add-only: a registration commits to an id in its SIPA address, so removing an entry would brick every
  ///         registration bound to it.
  mapping(uint256 => address) public beneficiaries;
  /// @notice The id the next `addBeneficiary` assigns; also the count of beneficiaries added so far.
  uint256 public nextBeneficiaryId;

  event FeeWaived(address indexed owner, bytes32 indexed nameHash, uint256 nonce, uint256 deadline);
  event BeneficiaryAdded(uint256 indexed beneficiaryId, address indexed beneficiary);
  event SIPAImplementationAdded(address indexed implementation);

  constructor(
    IVerifier _verifier,
    address _domainOwner,
    IOxideAccountFactory _factory,
    address _initialBeneficiary,
    IERC20 _feeToken,
    uint256 _registrationMin,
    uint256 _registrationFee
  ) EIP712("Oxide AccountRegistry", "1") {
    require(address(_factory) != address(0), Errors.AccountRegistry__ZeroFactory());
    require(address(_feeToken) != address(0), Errors.AccountRegistry__ZeroFeeToken());
    verifier = _verifier;
    domainOwner = _domainOwner;
    depositSIPAImplementation = address(new DepositSIPA());
    registrationSIPAImplementation = address(new RegistrationSIPA());
    _addSIPAImplementation(depositSIPAImplementation);
    _addSIPAImplementation(registrationSIPAImplementation);
    FACTORY = _factory;
    FEE_TOKEN = _feeToken;
    REGISTRATION_MIN = _registrationMin;
    REGISTRATION_FEE = _registrationFee;
    // Seed the allowlist with the initial funder as beneficiary id 0; the zero-address guard is in `_addBeneficiary`.
    _addBeneficiary(_initialBeneficiary);
  }

  function supportsInterface(bytes4 interfaceID) public pure override returns (bool) {
    return interfaceID == type(IExtendedResolver).interfaceId || super.supportsInterface(interfaceID);
  }

  function transferDomainOwnership(address newDomainOwner) external {
    if (msg.sender != domainOwner) revert Errors.AccountRegistry__NotDomainOwner();
    domainOwner = newDomainOwner;
  }

  /// @notice Add a fee beneficiary (an FPC funder) to the allowlist and return its id. Domain-owner gated and
  ///         add-only: a registration's signed record commits to a `beneficiaryId`, so an entry is never removed —
  ///         that would brick every registration bound to it. On an FPC roll the operator adds the new funder here and
  ///         new registrations select it, with no registry redeploy.
  function addBeneficiary(address beneficiary) external returns (uint256 beneficiaryId) {
    if (msg.sender != domainOwner) revert Errors.AccountRegistry__NotDomainOwner();
    beneficiaryId = _addBeneficiary(beneficiary);
  }

  function _addBeneficiary(address beneficiary) internal returns (uint256 beneficiaryId) {
    require(beneficiary != address(0), Errors.AccountRegistry__ZeroBeneficiary());
    beneficiaryId = nextBeneficiaryId++;
    beneficiaries[beneficiaryId] = beneficiary;
    emit BeneficiaryAdded(beneficiaryId, beneficiary);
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

  /// @dev Loads the user and resolver records backing `nameHash`, reverting if the name is not
  ///      registered, the user's resolver has no record, or the resolver's deposit pool serves a
  ///      different rollup version than the user.
  function _loadResolutionRecords(bytes32 nameHash)
    internal
    view
    returns (User storage user, Resolver storage resolver)
  {
    user = users[userByNameHash[nameHash]];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();

    resolver = resolvers[user.resolver];
    if (bytes(resolver.url).length == 0) revert Errors.AccountRegistry__ResolverNotFound(user.resolver);

    uint256 resolverVersion = resolver.depositPool.rollupVersion();
    if (resolverVersion != user.rollupVersion) {
      revert Errors.AccountRegistry__RollupVersionMismatch(resolverVersion, user.rollupVersion);
    }
  }

  /// @inheritdoc IExtendedResolver
  function resolve(bytes calldata name, bytes calldata data) external view override returns (bytes memory) {
    bytes32 nameHash = _extractNameHash(data);
    (, Resolver storage resolver) = _loadResolutionRecords(nameHash);

    string[] memory urls = new string[](1);
    urls[0] = resolver.url;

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
    (User storage user, Resolver storage resolver) = _loadResolutionRecords(nameHash);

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
    if (!_samePoint(resolution.resolverPublicKey, resolver.publicKey)) {
      revert Errors.AccountRegistry__ResolverRecordMismatch();
    }

    address sipa = SIPAFactory.computeSIPA(
      depositSIPAImplementation,
      // A deposit intent commits to its recipient: intentHash = keccak256(abi.encode(recipientCommitment)).
      keccak256(abi.encode(resolution.recipientCommitment)),
      _deriveRecoveryAddress(user.publicKey, uint256(resolution.sharedSecretSalt)),
      user.rollupVersion,
      address(resolver.depositPool),
      address(resolver.depositFeeStore),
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
  ///      this exact field order. Carrying the routing keys (`publicKey`, `l2Address`, `resolver`) lets the name
  ///      resolve for inbound payments the instant it is written, with no follow-up L1 writes. `beneficiaryId` selects
  ///      the allowlisted funder the fee flows to; committing it binds it to the SIPA address and the consent
  ///      signature, so a relayer cannot redirect the fee. `recipientCommitment` is the owner's L2 recipient the
  ///      deposit remainder bridges to; `register` returns it so the SIPA base routes the remainder there.
  struct RegistrationRecord {
    bytes32 nameHash;
    address owner;
    K1Point publicKey;
    bytes32 l2Address;
    address resolver;
    uint256 rollupVersion;
    uint256 beneficiaryId;
    bytes32 recipientCommitment;
  }

  /// @notice Register a name from a funded registration SIPA and return the fund routing the SIPA base applies. Only a
  ///         registration SIPA clone whose `intentHash` commits to `registrationData` may call this, so the routing
  ///         keys the payer funded cannot be swapped for a different address. Writes the whole record, so the name
  ///         resolves immediately. Moves no tokens: the base transfers the returned fee and bridges the remainder.
  function register(
    address token,
    bytes calldata registrationData,
    bytes calldata consentSig,
    DomainAuth calldata domainAuth,
    FeeWaiver calldata feeWaiver
  ) external returns (address feeRecipient, uint256 fee, bytes32 remainderRecipient) {
    // 1. The caller is a registration SIPA clone whose `intentHash` == keccak256(registrationData).
    _requireRegistrationSIPA(msg.sender, registrationData);

    // 2. A registration can only be bought with the fee token, so a deposit in another portaled token cannot buy one.
    require(token == address(FEE_TOKEN), Errors.AccountRegistry__FeeTokenMismatch(token, address(FEE_TOKEN)));

    RegistrationRecord memory r = abi.decode(registrationData, (RegistrationRecord));
    require(r.nameHash != bytes32(0), Errors.AccountRegistry__EmptyNameHash());

    // 3. consentSig binds the full record, the chain, and this registry, and recovers to a bootstrap key whose
    //    predicted account is the record's owner. The recovered key is reused to deploy that account in step 10.
    address bootstrapKey = ECDSA.recover(_consentDigest(registrationData), consentSig);
    address ownerAccount = FACTORY.predictAccountAddress(bootstrapKey);
    require(ownerAccount == r.owner, Errors.AccountRegistry__InvalidConsent(ownerAccount, r.owner));

    // 4. The claim consumed in step 8 binds (nameHash, owner), so a claim for another name cannot register this one.
    // 7. The name must be free here and the owner must not already hold a record.
    require(userByNameHash[r.nameHash] == address(0), Errors.AccountRegistry__NameHashAlreadyRegistered());
    require(users[r.owner].nameHash == bytes32(0), Errors.AccountRegistry__UserAlreadyExists());
    _isValidPublicKey(r.publicKey);

    // 5 + 6. A valid waiver drops the fee from both the floor and the routing; the bridge minimum still applies. The
    //    fee is routed to the allowlisted beneficiary the signed record selects, so a relayer cannot redirect it. The
    //    base performs the transfer from the returned routing; this only checks the floor and resolves the recipient.
    fee = _consumeFeeWaiverIfPresent(r.nameHash, r.owner, feeWaiver) ? 0 : REGISTRATION_FEE;
    uint256 balance = FEE_TOKEN.balanceOf(msg.sender);
    uint256 floor = REGISTRATION_MIN + fee;
    require(balance >= floor, Errors.AccountRegistry__BalanceBelowFloor(balance, floor));
    if (fee > 0) {
      feeRecipient = beneficiaries[r.beneficiaryId];
      require(feeRecipient != address(0), Errors.AccountRegistry__BeneficiaryNotAllowlisted(r.beneficiaryId));
    }

    // 8. Consume the claim: deadline, nonce burn, domain-owner signature, and the NameClaimed event, on-chain forever.
    _consumeDomainAuth(r.nameHash, r.owner, domainAuth);

    // 9. Write the whole record from the signed payload.
    _writeRegistration(r);

    // 10. Deploy the owner's 4337 account if it has none yet, so it is live for its XMTP binding and later ops. The
    //     factory is idempotent, but the code check skips the external call for an already-deployed account.
    if (r.owner.code.length == 0) {
      FACTORY.deploy(bootstrapKey);
    }

    // The base bridges the remainder to the owner's L2 recipient the payer committed to in the record.
    remainderRecipient = r.recipientCommitment;
  }

  /// @dev The consent digest: `keccak256(registrationData, chainId, registryAddress)`. Binding the chain and this
  ///      registry stops a consent signature from being replayed against another chain or registry.
  function _consentDigest(bytes calldata registrationData) internal view returns (bytes32) {
    return keccak256(abi.encode(registrationData, block.chainid, address(this)));
  }

  /// @dev Rejects any caller that is not a registration SIPA clone this registry deployed, then binds
  ///      `registrationData` to that clone by re-deriving its address from its own code and matching `intentHash`.
  ///      Re-deriving specifically against `registrationSIPAImplementation` rejects a clone of any other intent: only
  ///      a registration SIPA registers. A byte-identical clone from another deployer lands at a different address, so
  ///      the caller cannot fake it.
  function _requireRegistrationSIPA(address caller, bytes calldata registrationData) internal view {
    uint256 codeLength = caller.code.length;
    require(codeLength >= 45 && codeLength <= 24_576, Errors.AccountRegistry__CallerNotSIPA(caller));
    bytes memory cloneArgs = Clones.fetchCloneArgs(caller);
    require(
      caller
        == Clones.predictDeterministicAddressWithImmutableArgs(
          registrationSIPAImplementation, cloneArgs, bytes32(0), address(this)
        ),
      Errors.AccountRegistry__CallerNotSIPA(caller)
    );
    SIPABase.Args memory args = abi.decode(cloneArgs, (SIPABase.Args));
    require(args.intentHash == keccak256(registrationData), Errors.AccountRegistry__RegistrationDataMismatch());
  }

  /// @dev Verifies and consumes an operator fee waiver over `(nameHash, owner)` if one is present; an empty
  ///      signature means none. Returns whether the fee is waived.
  function _consumeFeeWaiverIfPresent(bytes32 nameHash, address owner, FeeWaiver calldata waiver)
    internal
    returns (bool)
  {
    if (waiver.signature.length == 0) return false;
    if (block.timestamp > waiver.deadline) revert Errors.AccountRegistry__WaiverExpired();
    if (usedWaiverNonces[waiver.nonce]) revert Errors.AccountRegistry__WaiverNonceAlreadyUsed();

    bytes32 structHash = keccak256(abi.encode(FEE_WAIVER_TYPEHASH, nameHash, owner, waiver.nonce, waiver.deadline));
    if (ECDSA.recover(_hashTypedDataV4(structHash), waiver.signature) != domainOwner) {
      revert Errors.AccountRegistry__InvalidWaiverSignature();
    }

    usedWaiverNonces[waiver.nonce] = true;
    emit FeeWaived(owner, nameHash, waiver.nonce, waiver.deadline);
    return true;
  }

  /// @dev Writes the record and mirror index, and emits the same field-level creation events as `userSignup`.
  function _writeRegistration(RegistrationRecord memory r) internal {
    users[r.owner] = User({
      nameHash: r.nameHash,
      l2Address: r.l2Address,
      rollupVersion: r.rollupVersion,
      publicKey: r.publicKey,
      resolver: r.resolver
    });
    userByNameHash[r.nameHash] = r.owner;

    emit UserSignup(r.owner);
    emit UserNameHashChange(r.owner, 0, r.nameHash);
    emit UserL2AddressChange(r.owner, 0, r.l2Address, 0, r.rollupVersion);
    emit UserPublicKeyChange(r.owner, K1Point(0, 0), r.publicKey);
    emit UserResolverChange(r.owner, address(0), r.resolver);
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
    emit UserResolverChange(msg.sender, address(0), user.resolver);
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

  /// @notice Updates the caller's resolver.
  function updateUserResolver(address resolver) external {
    User storage user = users[msg.sender];
    if (user.nameHash == bytes32(0)) revert Errors.AccountRegistry__UserNotFound();
    emit UserResolverChange(msg.sender, user.resolver, resolver);
    user.resolver = resolver;
  }

  // ---------------------------------------------------------------------------
  // Resolver entry management
  // ---------------------------------------------------------------------------

  function resolverSignup(Resolver calldata resolver) external {
    if (bytes(resolver.url).length == 0) {
      revert Errors.AccountRegistry__EmptyResolverURL();
    }

    if (bytes(resolvers[msg.sender].url).length != 0) {
      revert Errors.AccountRegistry__ResolverAlreadyExists(msg.sender);
    }

    if (address(resolver.depositPool) == address(0)) {
      revert Errors.AccountRegistry__EmptyDepositPool();
    }

    if (address(resolver.depositFeeStore) == address(0)) {
      revert Errors.AccountRegistry__EmptyDepositFeeStore();
    }

    if (resolver.l2Address == bytes32(0)) {
      revert Errors.AccountRegistry__EmptyResolverL2Address();
    }

    _isValidPublicKey(resolver.publicKey);

    resolvers[msg.sender] = resolver;
    resolverAddresses.push(msg.sender);

    emit ResolverSignup(msg.sender);
    emit ResolverL2AddressChange(msg.sender, 0, resolver.l2Address);
    emit ResolverURLChange(msg.sender, "", resolver.url);
    emit ResolverDepositPoolChange(msg.sender, IDepositPool(address(0)), resolver.depositPool);
    emit ResolverDepositFeeStoreChange(msg.sender, IDepositFeeStore(address(0)), resolver.depositFeeStore);
    emit ResolverPublicKeyChange(msg.sender, K1Point(0, 0), resolver.publicKey);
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
      revert Errors.AccountRegistry__ResolverNotFound(msg.sender);
    }
    _;
  }

  /// @notice Updates the calling resolver's gateway URL.
  function updateResolverURL(string calldata url) external onlyRegisteredResolver {
    if (bytes(url).length == 0) {
      revert Errors.AccountRegistry__EmptyResolverURL();
    }

    Resolver storage resolver = resolvers[msg.sender];
    emit ResolverURLChange(msg.sender, resolver.url, url);
    resolver.url = url;
  }

  /// @notice Updates the calling resolver's L2 broadcasting account.
  function updateResolverL2Address(bytes32 l2Address) external onlyRegisteredResolver {
    if (l2Address == bytes32(0)) {
      revert Errors.AccountRegistry__EmptyResolverL2Address();
    }

    Resolver storage resolver = resolvers[msg.sender];
    emit ResolverL2AddressChange(msg.sender, resolver.l2Address, l2Address);
    resolver.l2Address = l2Address;
  }

  /// @notice Updates the calling resolver's deposit pool.
  function updateResolverDepositPool(IDepositPool depositPool) external onlyRegisteredResolver {
    if (address(depositPool) == address(0)) {
      revert Errors.AccountRegistry__EmptyDepositPool();
    }

    Resolver storage resolver = resolvers[msg.sender];
    emit ResolverDepositPoolChange(msg.sender, resolver.depositPool, depositPool);
    resolver.depositPool = depositPool;
  }

  /// @notice Updates the calling resolver's deposit fee store.
  function updateResolverDepositFeeStore(IDepositFeeStore depositFeeStore) external onlyRegisteredResolver {
    if (address(depositFeeStore) == address(0)) {
      revert Errors.AccountRegistry__EmptyDepositFeeStore();
    }

    Resolver storage resolver = resolvers[msg.sender];
    emit ResolverDepositFeeStoreChange(msg.sender, resolver.depositFeeStore, depositFeeStore);
    resolver.depositFeeStore = depositFeeStore;
  }

  /// @notice Updates the calling resolver's public key.
  function updateResolverPublicKey(K1Point calldata publicKey) external onlyRegisteredResolver {
    _isValidPublicKey(publicKey);
    Resolver storage resolver = resolvers[msg.sender];
    emit ResolverPublicKeyChange(msg.sender, resolver.publicKey, publicKey);
    resolver.publicKey = publicKey;
  }
}
