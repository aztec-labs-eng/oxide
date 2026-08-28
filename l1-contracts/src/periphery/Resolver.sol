// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IExtendedResolver} from "./interfaces/IExtendedResolver.sol";
import {IResolver} from "./interfaces/IResolver.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {SupportsInterface} from "./SupportsInterface.sol";
import {AccountRegistry} from "./AccountRegistry.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice The swappable CCIP resolution module (ENSIP-10 + EIP-3668): everything coupled to the resolver circuit
/// or to resolution policy lives here, reading records off the permanent `AccountRegistry` and deriving SIPA
/// addresses through the permanent `SIPAFactory`. A circuit change is: deploy a new verifier + a new `Resolver`,
/// then one `AccountRegistry.updateResolver` call from the owner. This is the on-chain resolver contract in ENS
/// terms; the registry's `ResolverOperator` record names the entity that operates the off-chain resolver service
/// (the CCIP gateway). Its only state is `operatorPublicKeys`, the circuit-era operator key held here so the
/// registry keeps the final (SIPA v2) key shape.
contract Resolver is IExtendedResolver, IResolver, SupportsInterface {
  // ---------------------------------------------------------------------------
  // Errors
  // ---------------------------------------------------------------------------

  /// @notice EIP-3668: directs the client to the CCIP gateway URL stored in the user's resolver-operator record, then
  ///         back to `resolveWithProof`.
  error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);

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

  /// @dev Decoded form of the resolver circuit's public-inputs vector.
  struct ResolutionPublicInputs {
    bytes32 recipientCommitment;
    bytes32 sharedSecretSalt;
    AccountRegistry.K1Point userPublicKey;
    bytes32 userL2Address;
    AccountRegistry.K1Point resolverPublicKey;
    uint32 day;
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  AccountRegistry public immutable REGISTRY;
  SIPAFactory public immutable SIPA_FACTORY;
  IVerifier public immutable VERIFIER;

  /// @notice The operator's circuit key: the secp256k1 point `resolveWithProof` binds the proof's resolver key to.
  /// @dev Lives here and not in the registry because only this module's circuit uses it; dies with the module.
  mapping(address => AccountRegistry.K1Point) public operatorPublicKeys;
  /// @dev The deposit-intent implementation a CCIP resolution derives against; pinned from the factory at
  ///      construction (both are deployment constants).
  address public immutable DEPOSIT_SIPA_IMPLEMENTATION;
  /// @dev The registration-intent implementation; pinned from the factory so `isSIPA` blesses registration clones
  ///      alongside deposit clones.
  address public immutable REGISTRATION_SIPA_IMPLEMENTATION;

  event OperatorPublicKeyUpdated(address indexed operator, AccountRegistry.K1Point publicKey);

  constructor(AccountRegistry _registry, SIPAFactory _sipaFactory, IVerifier _verifier) {
    REGISTRY = _registry;
    SIPA_FACTORY = _sipaFactory;
    VERIFIER = _verifier;
    DEPOSIT_SIPA_IMPLEMENTATION = _sipaFactory.depositSIPAImplementation();
    REGISTRATION_SIPA_IMPLEMENTATION = _sipaFactory.registrationSIPAImplementation();
  }

  function supportsInterface(bytes4 interfaceID) public pure override returns (bool) {
    return interfaceID == type(IExtendedResolver).interfaceId || super.supportsInterface(interfaceID);
  }

  // ---------------------------------------------------------------------------
  // Operator circuit key
  // ---------------------------------------------------------------------------

  /// @notice Creates or replaces the caller's circuit key — an upsert keyed by msg.sender, like the registry's
  ///         operator record. Resolution fails for an operator that has not set it.
  function updateOperatorPublicKey(AccountRegistry.K1Point calldata publicKey) external {
    _isValidOperatorPublicKey(publicKey);
    operatorPublicKeys[msg.sender] = publicKey;
    emit OperatorPublicKeyUpdated(msg.sender, publicKey);
  }

  /// @dev Mirror of `AccountRegistry._isValidPublicKey`, which no longer covers operator keys.
  function _isValidOperatorPublicKey(AccountRegistry.K1Point memory pk) internal pure {
    if (pk.x == 0 || pk.x >= SECP256K1_N || pk.y >= SECP256K1_P) {
      revert Errors.Resolver__InvalidOperatorPublicKey();
    }

    // On-curve check `y^2 == x^3 + 7`.
    uint256 xSquared = mulmod(pk.x, pk.x, SECP256K1_P);
    uint256 xCubed = mulmod(xSquared, pk.x, SECP256K1_P);
    uint256 xCubedPlus7 = addmod(xCubed, 7, SECP256K1_P);
    uint256 ySquared = mulmod(pk.y, pk.y, SECP256K1_P);
    if (ySquared != xCubedPlus7) revert Errors.Resolver__InvalidOperatorPublicKey();
  }

  // ---------------------------------------------------------------------------
  // SIPA authentication
  // ---------------------------------------------------------------------------

  /// @inheritdoc IResolver
  /// @dev Re-derives the caller's address from its own code and args against the implementations this module
  ///      blesses: a byte-identical clone from another deployer lands elsewhere, so the caller cannot fake it. The
  ///      blessed set is immutable here — a new intent implementation ships in a new resolver module, added to the
  ///      registry's module list and made the default, so the Pool's gate follows without a Pool change. Coupled to
  ///      concrete implementations, which is exactly why it lives here and not in the registry.
  function isSIPA(address caller) external view override returns (bool) {
    uint256 codeLength = caller.code.length;
    if (codeLength < 45 || codeLength > 24_576) return false;
    bytes memory cloneArgs = Clones.fetchCloneArgs(caller);
    return caller
        == Clones.predictDeterministicAddressWithImmutableArgs(
        DEPOSIT_SIPA_IMPLEMENTATION, cloneArgs, bytes32(0), address(SIPA_FACTORY)
      )
      || caller
        == Clones.predictDeterministicAddressWithImmutableArgs(
        REGISTRATION_SIPA_IMPLEMENTATION, cloneArgs, bytes32(0), address(SIPA_FACTORY)
      );
  }

  // ---------------------------------------------------------------------------
  // CCIP resolution (ENSIP-10 + EIP-3668)
  // ---------------------------------------------------------------------------

  /// @dev Loads the user and resolver-operator records backing `nameHash` off the registry, reverting if the name is
  ///      not registered, the user's resolver operator has no record, or the operator's deposit pool serves a different
  ///      rollup version than the user. These reverts are resolution policy, so they live here, not in the
  ///      registry's deliberately dumb getters.
  function _loadResolutionRecords(bytes32 nameHash)
    internal
    view
    returns (AccountRegistry.User memory user, AccountRegistry.ResolverOperator memory resolverOperator)
  {
    (, user) = REGISTRY.getUserByNameHash(nameHash);
    if (user.nameHash == bytes32(0)) revert Errors.Resolver__UserNotFound();

    resolverOperator = REGISTRY.getResolverOperator(user.resolverOperator);
    if (bytes(resolverOperator.url).length == 0) {
      revert Errors.Resolver__ResolverOperatorNotFound(user.resolverOperator);
    }

    uint256 resolverOperatorVersion = IDepositPool(resolverOperator.oxidePortal).rollupVersion();
    if (resolverOperatorVersion != user.rollupVersion) {
      revert Errors.Resolver__RollupVersionMismatch(resolverOperatorVersion, user.rollupVersion);
    }
  }

  /// @inheritdoc IExtendedResolver
  /// @dev `OffchainLookup.sender` and the callback selector are this module's own — EIP-3668 requires the client
  ///      to call back the contract it called, which is exactly why resolution cannot stay a facade on the
  ///      registry.
  function resolve(bytes calldata name, bytes calldata data) external view override returns (bytes memory) {
    bytes32 nameHash = _extractNameHash(data);
    (, AccountRegistry.ResolverOperator memory resolverOperator) = _loadResolutionRecords(nameHash);

    string[] memory urls = new string[](1);
    urls[0] = resolverOperator.url;

    bytes memory callData = abi.encodeWithSelector(Resolver.resolve.selector, name, data);
    revert OffchainLookup(address(this), urls, callData, this.resolveWithProof.selector, abi.encode(nameHash));
  }

  /// @dev Extracts the ENS namehash (`node`) from an ENSIP-10 inner resolution call. `data` is the
  ///      ABI-encoded call to the underlying resolver function, where `node` is always the first
  ///      argument: `selector (4 bytes) ++ abi.encode(bytes32 node, ...)`. We only answer
  ///      `addr(bytes32)`, so any other selector reverts.
  function _extractNameHash(bytes calldata data) internal pure returns (bytes32) {
    if (data.length != 36) revert Errors.Resolver__MalformedResolveData();
    // casting to 'bytes4' is safe because we only want the leading function selector and the
    // length check above guarantees at least 4 bytes are present.
    // forge-lint: disable-next-line(unsafe-typecast)
    bytes4 selector = bytes4(data);
    if (selector != ADDR_SELECTOR) revert Errors.Resolver__UnsupportedResolverFunction(selector);
    return bytes32(data[4:36]);
  }

  /// @notice EIP-3668 callback: verify the resolver's proof and return the SIPA.
  function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
    bytes32 nameHash = abi.decode(extraData, (bytes32));
    (AccountRegistry.User memory user, AccountRegistry.ResolverOperator memory resolverOperator) =
      _loadResolutionRecords(nameHash);

    (bytes memory proof, bytes32[] memory publicInputs, address expectedSIPA) =
      abi.decode(response, (bytes, bytes32[], address));
    if (!VERIFIER.verify(proof, publicInputs)) revert Errors.Resolver__InvalidProof();

    ResolutionPublicInputs memory resolution = _deserializePublicInputs(publicInputs);

    // Accept any day index spanned by [block.timestamp - grace, block.timestamp + grace]. Away from a
    // boundary that is a single day; within `DAY_BOUNDARY_GRACE` of midnight it spans two adjacent days.
    uint256 earliestDay = (block.timestamp - DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    uint256 latestDay = (block.timestamp + DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    if (resolution.day < earliestDay || resolution.day > latestDay) {
      // forge-lint: disable-next-line(unsafe-typecast)
      revert Errors.Resolver__StaleProof(resolution.day, uint32(block.timestamp / SECONDS_PER_DAY));
    }

    // Values used as public inputs must match the stored records: the user record in the registry, the operator's
    // circuit key in this module.
    if (!_samePoint(resolution.userPublicKey, user.publicKey) || resolution.userL2Address != user.l2Address) {
      revert Errors.Resolver__UserRecordMismatch();
    }
    AccountRegistry.K1Point memory operatorPublicKey = operatorPublicKeys[user.resolverOperator];
    if (operatorPublicKey.x == 0) revert Errors.Resolver__OperatorPublicKeyNotSet(user.resolverOperator);
    if (!_samePoint(resolution.resolverPublicKey, operatorPublicKey)) {
      revert Errors.Resolver__ResolverOperatorRecordMismatch();
    }

    address sipa = SIPA_FACTORY.predictSIPA(
      DEPOSIT_SIPA_IMPLEMENTATION,
      // A deposit intent commits to its recipient: intentHash = keccak256(abi.encode(recipientCommitment)).
      keccak256(abi.encode(resolution.recipientCommitment)),
      _deriveRecoveryAddress(user.publicKey, uint256(resolution.sharedSecretSalt)),
      user.rollupVersion,
      resolverOperator.oxidePortal,
      address(resolverOperator.depositFeeStore),
      // CCIP resolutions always produce resweepable SIPAs: Non-resweepable SIPAs are only for self-broadcast payment
      // links, whose contract consumes exactly one.
      true
    );

    // Assert the SIPA derived here matches the one returned by the resolver, to prevent returning a SIPA the
    // resolver isn't watching. This could happen if the oxide portal or deposit fee store were updated in the
    // AccountRegistry between the resolver's response and this resolution.
    if (sipa != expectedSIPA) revert Errors.Resolver__SIPAMismatch(expectedSIPA, sipa);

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

  function _samePoint(AccountRegistry.K1Point memory a, AccountRegistry.K1Point memory b) internal pure returns (bool) {
    return a.x == b.x && a.y == b.y;
  }

  /// @notice Derives the SIPA recovery address `address(pk + salt * G)` for the cost of a single `ecrecover`
  ///         precompile call, via the "ecrecover-as-ecmul" trick:
  ///         https://ethresear.ch/t/you-can-kinda-abuse-ecrecover-to-do-ecmul-in-secp256k1-today/2384
  ///         TODO(benesjan): the recovery kit must keep this v1 salt derivation for SIPAs this module minted, even
  ///         after the SIPA v2 cutover.
  /// @dev `ecrecover(z, v, r, s)` returns `address(r^-1 * (s*R - z*G))` where `R` is the curve point with
  ///      x-coordinate `r` and y-parity given by `v`. Passing `r = s = pk.x` and `v = 27 + (pk.y & 1)` makes
  ///      `R = pk`, and `z = -salt*pk.x mod N` collapses the expression to
  ///      `pk.x^-1 * (pk.x*pk + salt*pk.x*G) = pk + salt*G`. The trick's preconditions (`0 < pk.x < N`, `pk` on
  ///      curve) are enforced by the registry's `_isValidPublicKey` at record-write time.
  function _deriveRecoveryAddress(AccountRegistry.K1Point memory pk, uint256 salt) internal pure returns (address) {
    uint8 v = uint8(27 + (pk.y & 1));
    bytes32 r = bytes32(pk.x);
    return ecrecover(bytes32(SECP256K1_N - mulmod(salt, pk.x, SECP256K1_N)), v, r, r);
  }

  /// @dev Reassembles a K1Point from four consecutive 128-bit limbs in `publicInputs`, laid out as
  ///      (xlo, xhi, ylo, yhi) starting at `offset`
  function _deserializeK1Point(bytes32[] memory publicInputs, uint256 offset)
    internal
    pure
    returns (AccountRegistry.K1Point memory point)
  {
    point.x = (uint256(publicInputs[offset + 1]) << 128) | uint256(publicInputs[offset]);
    point.y = (uint256(publicInputs[offset + 3]) << 128) | uint256(publicInputs[offset + 2]);
  }
}
