// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IExtendedResolver} from "./interfaces/IExtendedResolver.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {SupportsInterface} from "./SupportsInterface.sol";
import {AccountMetadataRegistry} from "./AccountMetadataRegistry.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {SIPABase} from "./SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title Resolver
/// @notice Answers ENS `addr(bytes32)` lookups for a registered name with the deposit address to pay it: an
///         ENSIP-10 extended resolver that sends the client to the user's CCIP gateway (EIP-3668) and then verifies
///         the proof the gateway returns.
/// @dev Stateless and swappable. Names come from the permanent `NameRegistry`, records from the
///      `AccountMetadataRegistry` it points at, and deposit addresses are derived through the permanent
///      `SIPAFactory`, so a change to the resolver circuit is a new verifier plus a new `Resolver`, adopted with one
///      `NameRegistry.updateResolver` call. This is the on-chain resolver; the off-chain gateway service is named by
///      each user's `ResolverOperator` record.
contract Resolver is IExtendedResolver, SupportsInterface {
  /// @notice EIP-3668: directs the client to the CCIP gateway named by the user's resolver-operator record, and then
  ///         back to `resolveWithProof`.
  /// @param sender This contract; EIP-3668 requires the callback to return to the contract that reverted.
  /// @param urls Gateway URLs to query.
  /// @param callData Request payload for the gateway.
  /// @param callbackFunction Selector the client calls with the gateway response.
  /// @param extraData Opaque context handed back to the callback.
  error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);

  /// @dev ENSIP-1 `addr(bytes32)` selector, the only resolution answered.
  bytes4 private constant ADDR_SELECTOR = 0x3b3b57de;

  /// @dev Seconds per day. A proof's `day` is `timestamp / SECONDS_PER_DAY` as its prover observed it.
  uint256 private constant SECONDS_PER_DAY = 86_400;

  /// @dev Tolerance around midnight, so a proof minted just before a day boundary still verifies just after it.
  uint256 private constant DAY_BOUNDARY_GRACE = 30 minutes;

  /// @dev Number of public inputs the resolver circuit exposes.
  uint256 private constant PUBLIC_INPUTS_LENGTH = 12;

  uint256 private constant SECP256K1_N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);

  /// @dev Decoded form of the resolver circuit's public-inputs vector.
  /// @param recipientCommitment L2 recipient the derived deposit address pays into.
  /// @param sharedSecretSalt Salt offsetting the user's public key to the SIPA recovery address.
  /// @param userPublicKey The user's key, checked against their record.
  /// @param userL2Address The user's L2 address, checked against their record.
  /// @param resolverPublicKey The gateway operator's key, checked against their record.
  /// @param day Day index the prover observed, checked for staleness.
  struct ResolutionPublicInputs {
    bytes32 recipientCommitment;
    bytes32 sharedSecretSalt;
    AccountMetadataRegistry.K1Point userPublicKey;
    bytes32 userL2Address;
    AccountMetadataRegistry.K1Point resolverPublicKey;
    uint32 day;
  }

  /// @notice Registry names are resolved against.
  INameRegistry public immutable NAME_REGISTRY;

  /// @notice Factory deposit addresses are derived through.
  SIPAFactory public immutable SIPA_FACTORY;

  /// @notice Verifier for the resolver circuit's proofs.
  IVerifier public immutable VERIFIER;

  /// @param _nameRegistry Registry to resolve names against.
  /// @param _sipaFactory Factory to derive deposit addresses through.
  /// @param _verifier Verifier for the resolver circuit.
  constructor(INameRegistry _nameRegistry, SIPAFactory _sipaFactory, IVerifier _verifier) {
    NAME_REGISTRY = _nameRegistry;
    SIPA_FACTORY = _sipaFactory;
    VERIFIER = _verifier;
  }

  /// @notice Whether this contract implements the interface identified by `interfaceID`.
  /// @param interfaceID ERC-165 interface identifier.
  /// @return True for `IExtendedResolver` and for the ERC-165 base's own interfaces.
  function supportsInterface(bytes4 interfaceID) public pure override returns (bool) {
    return interfaceID == type(IExtendedResolver).interfaceId || super.supportsInterface(interfaceID);
  }

  /// @dev Loads the user record behind `nameHash` and the record of the gateway operator serving it.
  ///      Reverts if the name is unregistered, if either record is missing, or if the operator's deposit pool serves
  ///      a different rollup version than the user's record names.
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
  /// @dev Never returns: it always reverts with `OffchainLookup`, sending the client to the gateway named by the
  ///      user's resolver-operator record. Only `addr(bytes32)` is answered. Because EIP-3668 makes the client call
  ///      back the contract that reverted, resolution cannot be a facade in front of the registry.
  function resolve(bytes calldata name, bytes calldata data) external view override returns (bytes memory) {
    bytes32 nameHash = _extractNameHash(data);
    (, AccountMetadataRegistry.ResolverOperator memory resolverOperator) = _loadResolutionRecords(nameHash);

    string[] memory urls = new string[](1);
    urls[0] = resolverOperator.url;

    bytes memory callData = abi.encodeWithSelector(Resolver.resolve.selector, name, data);
    revert OffchainLookup(address(this), urls, callData, this.resolveWithProof.selector, abi.encode(nameHash));
  }

  /// @dev Extracts the ENS namehash from an ENSIP-10 inner resolution call, which is laid out as a 4-byte selector
  ///      followed by `abi.encode(bytes32 node, ...)`. Reverts on anything that is not exactly `addr(bytes32)`.
  function _extractNameHash(bytes calldata data) internal pure returns (bytes32) {
    if (data.length != 36) revert Errors.Resolver__MalformedResolveData();
    // casting to 'bytes4' is safe because the length check above guarantees at least 4 bytes are present.
    // forge-lint: disable-next-line(unsafe-typecast)
    bytes4 selector = bytes4(data);
    if (selector != ADDR_SELECTOR) revert Errors.Resolver__UnsupportedResolverFunction(selector);
    return bytes32(data[4:36]);
  }

  /// @notice EIP-3668 callback: verifies the gateway's proof and returns the deposit address to pay.
  /// @param response Gateway response, `abi.encode(proof, publicInputs, expectedSIPA)`.
  /// @param extraData The namehash carried over from `resolve`.
  /// @return The deposit address, ABI-encoded.
  /// @dev Reverts unless the proof verifies, its `day` is current, its user and operator key material matches the
  ///      registry records, and the address derived here equals the one the gateway returned. The last check is what
  ///      keeps a resolution from handing out an address the gateway is not watching.
  function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
    bytes32 nameHash = abi.decode(extraData, (bytes32));
    (AccountMetadataRegistry.UserRecord memory user, AccountMetadataRegistry.ResolverOperator memory resolverOperator) =
      _loadResolutionRecords(nameHash);

    (bytes memory proof, bytes32[] memory publicInputs, address expectedSIPA) =
      abi.decode(response, (bytes, bytes32[], address));
    if (!VERIFIER.verify(proof, publicInputs)) revert Errors.Resolver__InvalidProof();

    ResolutionPublicInputs memory resolution = _deserializePublicInputs(publicInputs);

    // Accept any day index spanned by [block.timestamp - grace, block.timestamp + grace]: one day away from a
    // boundary, two within `DAY_BOUNDARY_GRACE` of midnight.
    uint256 earliestDay = (block.timestamp - DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    uint256 latestDay = (block.timestamp + DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    if (resolution.day < earliestDay || resolution.day > latestDay) {
      // casting to 'uint32' is safe because a day index cannot overflow uint32 for ~11.7M years.
      // forge-lint: disable-next-line(unsafe-typecast)
      revert Errors.Resolver__StaleProof(resolution.day, uint32(block.timestamp / SECONDS_PER_DAY));
    }

    if (!_samePoint(resolution.userPublicKey, user.publicKey) || resolution.userL2Address != user.l2Address) {
      revert Errors.Resolver__UserRecordMismatch();
    }
    if (!_samePoint(resolution.resolverPublicKey, resolverOperator.publicKey)) {
      revert Errors.Resolver__ResolverOperatorRecordMismatch();
    }

    address pool = resolverOperator.oxidePortal;
    address implementation = SIPA_FACTORY.implementationFor(pool, SIPABase.Intent.Deposit);
    if (implementation == address(0)) revert Errors.Resolver__NoImplementationForPool(pool);

    address sipa = SIPA_FACTORY.predictSIPA(
      implementation,
      // A deposit intent commits to its recipient alone.
      keccak256(abi.encode(resolution.recipientCommitment)),
      _deriveRecoveryAddress(user.publicKey, uint256(resolution.sharedSecretSalt)),
      user.rollupVersion,
      // Resolved deposit addresses are resweepable: a name's address is standing, and a payer may pay it more than
      // once. The one-shot flag is for intents a client derives to settle exactly once, such as registration.
      true
    );

    if (sipa != expectedSIPA) revert Errors.Resolver__SIPAMismatch(expectedSIPA, sipa);

    return abi.encode(sipa);
  }

  /// @dev Unpacks the circuit's public-inputs vector into `ResolutionPublicInputs`.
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

  /// @dev Whether two secp256k1 points are equal.
  function _samePoint(AccountMetadataRegistry.K1Point memory a, AccountMetadataRegistry.K1Point memory b)
    internal
    pure
    returns (bool)
  {
    return a.x == b.x && a.y == b.y;
  }

  /// @notice Derives the SIPA recovery address `address(pk + salt * G)` for the cost of one `ecrecover` precompile
  ///         call, via the "ecrecover-as-ecmul" trick:
  ///         https://ethresear.ch/t/you-can-kinda-abuse-ecrecover-to-do-ecmul-in-secp256k1-today/2384
  /// @param pk The user's secp256k1 public key.
  /// @param salt Scalar offsetting it, so each resolution derives a distinct address.
  /// @return The recovery address baked into the derived SIPA.
  /// @dev `ecrecover(z, v, r, s)` returns `address(r^-1 * (s*R - z*G))`, where `R` is the curve point with
  ///      x-coordinate `r` and y-parity from `v`. Passing `r = s = pk.x` and `v = 27 + (pk.y & 1)` makes `R = pk`,
  ///      and `z = -salt*pk.x mod N` collapses the expression to `pk + salt*G`. The trick needs `0 < pk.x < N` and
  ///      `pk` on the curve, which the metadata registry enforces when the record is written.
  function _deriveRecoveryAddress(AccountMetadataRegistry.K1Point memory pk, uint256 salt)
    internal
    pure
    returns (address)
  {
    uint8 v = uint8(27 + (pk.y & 1));
    bytes32 r = bytes32(pk.x);
    return ecrecover(bytes32(SECP256K1_N - mulmod(salt, pk.x, SECP256K1_N)), v, r, r);
  }

  /// @dev Reassembles a K1Point from four consecutive 128-bit limbs at `offset`, laid out as (xlo, xhi, ylo, yhi).
  function _deserializeK1Point(bytes32[] memory publicInputs, uint256 offset)
    internal
    pure
    returns (AccountMetadataRegistry.K1Point memory point)
  {
    point.x = (uint256(publicInputs[offset + 1]) << 128) | uint256(publicInputs[offset]);
    point.y = (uint256(publicInputs[offset + 3]) << 128) | uint256(publicInputs[offset + 2]);
  }
}
