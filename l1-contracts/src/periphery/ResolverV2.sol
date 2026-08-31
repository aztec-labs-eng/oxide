// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IExtendedResolver} from "./interfaces/IExtendedResolver.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {SupportsInterface} from "./SupportsInterface.sol";
import {AccountMetadataRegistry} from "./AccountMetadataRegistry.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {SIPABase} from "./SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";
import {R} from "@periphery/lib/bn254/Fp.sol";
import {Pairing} from "@periphery/lib/bn254/Pairing.sol";
import {HashToG1} from "@periphery/lib/bn254/HashToG1.sol";
import {HashToScalar} from "@periphery/lib/rfc9380/HashToScalar.sol";
import {Dleq} from "@periphery/lib/dleq/Dleq.sol";
import {Poseidon2} from "@periphery/lib/poseidon2/Poseidon2.sol";

/// @notice The swappable, stateless CCIP resolution module (ENSIP-10 + EIP-3668): everything coupled to the
/// resolution scheme or to resolution policy lives here, reading names off the permanent `NameRegistry`, records off
/// the `AccountMetadataRegistry` it points at, and deriving SIPA addresses through the permanent `SIPAFactory`. A
/// scheme change is: deploy a new resolution module, then one `NameRegistry.updateResolver` call from the owner. This
/// is the on-chain resolver contract in ENS terms; the metadata registry's `ResolverOperator` record names the entity
/// that operates the off-chain resolver service (the CCIP gateway).
contract ResolverV2 is IExtendedResolver, SupportsInterface {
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
  /// @dev The exact gateway response length: seven static ABI words.
  uint256 private constant RESPONSE_BYTES = 224;

  uint256 private constant SECP256K1_N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);

  /// @dev The decoded 224-byte gateway response. Only these seven values come from the gateway; every other input
  ///      of the verification is an authoritative on-chain value.
  struct Response {
    uint256 vx;
    uint256 vy;
    uint256 c;
    uint256 z;
    uint32 day;
    uint32 nonce;
    address expectedSIPA;
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  INameRegistry public immutable NAME_REGISTRY;
  SIPAFactory public immutable SIPA_FACTORY;

  constructor(INameRegistry _nameRegistry, SIPAFactory _sipaFactory) {
    NAME_REGISTRY = _nameRegistry;
    SIPA_FACTORY = _sipaFactory;
  }

  function supportsInterface(bytes4 interfaceID) public pure override returns (bool) {
    return interfaceID == type(IExtendedResolver).interfaceId || super.supportsInterface(interfaceID);
  }

  // ---------------------------------------------------------------------------
  // CCIP resolution (ENSIP-10 + EIP-3668)
  // ---------------------------------------------------------------------------

  /// @dev Loads the user and resolver-operator records backing `nameHash` off the registries, reverting if the name is
  ///      not registered or the operator's deposit pool serves a different rollup version than the user. The metadata
  ///      registry getters revert themselves for a missing user record or operator entry.
  function _loadResolutionRecords(bytes32 nameHash)
    internal
    view
    returns (
      AccountMetadataRegistry.UserRecord memory user,
      AccountMetadataRegistry.ResolverOperator memory resolverOperator
    )
  {
    address userAddress = NAME_REGISTRY.ownerOf(nameHash);
    if (userAddress == address(0)) revert Errors.Resolver__UserNotFound();

    AccountMetadataRegistry registry = AccountMetadataRegistry(NAME_REGISTRY.accountMetadataRegistry());
    user = registry.getUserRecord(userAddress);
    resolverOperator = registry.getResolverOperator(user.resolverOperator);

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
    (, AccountMetadataRegistry.ResolverOperator memory resolverOperator) = _loadResolutionRecords(nameHash);

    string[] memory urls = new string[](1);
    urls[0] = resolverOperator.url;

    bytes memory callData = abi.encodeWithSelector(ResolverV2.resolve.selector, name, data);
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

  /// @notice EIP-3668 callback: verify the gateway's pairing-based resolution and return the SIPA.
  function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
    bytes32 nameHash = abi.decode(extraData, (bytes32));
    (AccountMetadataRegistry.UserRecord memory user, AccountMetadataRegistry.ResolverOperator memory resolverOperator) =
      _loadResolutionRecords(nameHash);

    Response memory r = _decodeResponse(response);
    _requireDayInWindow(r.day);

    uint256[2] memory v = [r.vx, r.vy];

    // The 276-byte transcript prefix both hashed strings share: chainId, registry, node, A1, B2.
    bytes memory prefix = _transcriptPrefix(nameHash, resolverOperator.bn254KeyG1, user.bn254Key);

    // P = HashToG1(msg): the index point.
    uint256[2] memory p = HashToG1.hashToG1(_indexMessage(prefix, r.day, r.nonce), OxideConstants.DST_INDEX);
    if (p[0] == 0 && p[1] == 0) revert Errors.ResolverV2__IndexPointAtInfinity();

    // The DLEQ proves V = [a]P for the a behind the registered A1, bound to the full context including the
    // expected SIPA. `Dleq.verify` also enforces the canonical ranges of V, c and z.
    Dleq.verify(
      _proofContext(prefix, p, v, r),
      [resolverOperator.bn254KeyG1.x, resolverOperator.bn254KeyG1.y],
      p,
      v,
      r.c,
      r.z,
      OxideConstants.DST_DLEQ
    );

    address sipa = _deriveSIPA(user, resolverOperator, r, v);

    // Assert the SIPA derived here matches the one returned by the resolver.
    if (sipa != r.expectedSIPA) revert Errors.Resolver__SIPAMismatch(r.expectedSIPA, sipa);

    return abi.encode(sipa);
  }

  /// @dev Accept any day index spanned by [block.timestamp - grace, block.timestamp + grace].
  function _requireDayInWindow(uint32 day) internal view {
    uint256 earliestDay = (block.timestamp - DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    uint256 latestDay = (block.timestamp + DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    if (day < earliestDay || day > latestDay) {
      // forge-lint: disable-next-line(unsafe-typecast)
      revert Errors.Resolver__StaleProof(day, uint32(block.timestamp / SECONDS_PER_DAY));
    }
  }

  /// @dev The derivation: shared secret, both scalars, commitment, recovery address, and the
  ///      predicted SIPA for the deposit intent `abi.encode(recipientCommitment, day, nonce)`.
  function _deriveSIPA(
    AccountMetadataRegistry.UserRecord memory user,
    AccountMetadataRegistry.ResolverOperator memory resolverOperator,
    Response memory r,
    uint256[2] memory v
  ) internal view returns (address) {
    bytes memory gtBytes = Pairing.pairingSerialized(v, _pairingKey(user.bn254Key));

    bytes32 recipientCommitment = bytes32(
      Poseidon2.hashWithSeparator(
        OxideConstants.DOM_SEP__SECRET_HASH,
        HashToScalar.hashToScalar(gtBytes, OxideConstants.DST_BN254, R),
        uint256(user.l2Address)
      )
    );
    address recoveryAddress =
      _deriveRecoveryAddress(user.publicKey, HashToScalar.hashToScalar(gtBytes, OxideConstants.DST_SECP, SECP256K1_N));
    if (recoveryAddress == address(0)) revert Errors.ResolverV2__RecoveryAddressAtInfinity();

    address implementation = SIPA_FACTORY.implementationFor(resolverOperator.oxidePortal, SIPABase.Intent.DepositV2);
    if (implementation == address(0)) {
      revert Errors.ResolverV2__NoDepositV2Implementation(resolverOperator.oxidePortal);
    }

    return SIPA_FACTORY.predictSIPA(
      implementation,
      keccak256(abi.encode(recipientCommitment, r.day, r.nonce)),
      recoveryAddress,
      user.rollupVersion,
      /* resweepable =*/
      true
    );
  }

  // ---------------------------------------------------------------------------
  // Response decoding and transcripts
  // ---------------------------------------------------------------------------

  /// @dev Requires the exact 224-byte shape. `abi.decode` reverts on any non-zero upper padding of the `uint32`
  ///      and `address` words, so a word that is not a canonical encoding of its type never reaches the transcripts.
  function _decodeResponse(bytes calldata response) internal pure returns (Response memory r) {
    if (response.length != RESPONSE_BYTES) revert Errors.ResolverV2__MalformedResponse(response.length);
    (r.vx, r.vy, r.c, r.z, r.day, r.nonce, r.expectedSIPA) =
      abi.decode(response, (uint256, uint256, uint256, uint256, uint32, uint32, address));
    if (r.nonce >= OxideConstants.MAX_NONCE) revert Errors.ResolverV2__NonceOutOfRange(r.nonce);
  }

  /// @dev The 276 bytes `msg` and `ctx` share:
  ///      `u256(chainId) ‖ address20(nameRegistry) ‖ node32 ‖ g1(A1) ‖ g2(B2)`.
  ///      G2 coordinates serialize imaginary-first (EIP-197), exactly as the metadata registry stores them. Every
  ///      element is a value type, so `abi.encodePacked` is the fixed-width concatenation the spec requires.
  function _transcriptPrefix(
    bytes32 node,
    AccountMetadataRegistry.G1Point memory a1,
    AccountMetadataRegistry.G2Point memory b2
  ) internal view returns (bytes memory) {
    return abi.encodePacked(block.chainid, address(NAME_REGISTRY), node, a1.x, a1.y, b2.xIm, b2.xRe, b2.yIm, b2.yRe);
  }

  /// @dev The 284-byte hash-to-G1 message: the transcript prefix plus `u32(day) ‖ u32(nonce)`.
  function _indexMessage(bytes memory prefix, uint32 day, uint32 nonce) internal pure returns (bytes memory) {
    return abi.encodePacked(prefix, day, nonce);
  }

  /// @dev The 432-byte DLEQ context: the transcript prefix plus `g1(P) ‖ g1(V) ‖ u32(day) ‖ u32(nonce) ‖
  ///      address20(expectedSIPA)`.
  function _proofContext(bytes memory prefix, uint256[2] memory p, uint256[2] memory v, Response memory r)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encodePacked(prefix, p[0], p[1], v[0], v[1], r.day, r.nonce, r.expectedSIPA);
  }

  /// @dev The metadata registry stores B2 imaginary-first (EIP-197); the pairing library takes noble's real-first
  ///      limb order.
  function _pairingKey(AccountMetadataRegistry.G2Point memory b2) internal pure returns (uint256[4] memory) {
    return [b2.xRe, b2.xIm, b2.yRe, b2.yIm];
  }

  /// @notice Derives the SIPA recovery address `address(pk + recoveryTweak * G)` for the cost of a single
  ///         `ecrecover` precompile call, via the "ecrecover-as-ecmul" trick:
  ///         https://ethresear.ch/t/you-can-kinda-abuse-ecrecover-to-do-ecmul-in-secp256k1-today/2384
  /// @dev `ecrecover(z, v, r, s)` returns `address(r^-1 * (s*R - z*G))` where `R` is the curve point with
  ///      x-coordinate `r` and y-parity given by `v`. Passing `r = s = pk.x` and `v = 27 + (pk.y & 1)` makes
  ///      `R = pk`, and `z = -tweak*pk.x mod N` collapses the expression to
  ///      `pk.x^-1 * (pk.x*pk + tweak*pk.x*G) = pk + tweak*G`. The trick's preconditions (`0 < pk.x < N`, `pk` on
  ///      curve) are enforced by the metadata registry's `_isValidPublicKey` at record-write time. Returns
  ///      `address(0)` when the sum is the point at infinity, which the caller must reject.
  function _deriveRecoveryAddress(AccountMetadataRegistry.K1Point memory pk, uint256 tweak)
    internal
    pure
    returns (address)
  {
    uint8 v = uint8(27 + (pk.y & 1));
    bytes32 r = bytes32(pk.x);
    return ecrecover(bytes32(SECP256K1_N - mulmod(tweak, pk.x, SECP256K1_N)), v, r, r);
  }
}
