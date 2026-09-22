// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IExtendedResolver} from "./interfaces/IExtendedResolver.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {SupportsInterface} from "./SupportsInterface.sol";
import {AccountMetadataRegistry} from "./AccountMetadataRegistry.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {SIPABase} from "./SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";
import {R} from "@periphery/lib/bn254/Fp.sol";
import {Pairing} from "@periphery/lib/bn254/Pairing.sol";
import {HashToG1} from "@periphery/lib/bn254/HashToG1.sol";
import {HashToScalar} from "@periphery/lib/rfc9380/HashToScalar.sol";
import {Dleq} from "@periphery/lib/dleq/Dleq.sol";
import {Poseidon2} from "@periphery/lib/poseidon2/Poseidon2.sol";

contract ResolverV2 is IExtendedResolver, SupportsInterface {
  error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);

  bytes4 private constant ADDR_SELECTOR = 0x3b3b57de;
  uint256 private constant SECONDS_PER_DAY = 86_400;
  uint256 private constant DAY_BOUNDARY_GRACE = 30 minutes;
  uint256 private constant RESPONSE_BYTES = 224;

  uint256 private constant SECP256K1_N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);

  struct Response {
    uint256 vx;
    uint256 vy;
    uint256 c;
    uint256 z;
    uint32 day;
    uint32 nonce;
    address expectedSIPA;
  }

  INameRegistry public immutable NAME_REGISTRY;
  SIPAFactory public immutable SIPA_FACTORY;

  constructor(INameRegistry _nameRegistry, SIPAFactory _sipaFactory) {
    NAME_REGISTRY = _nameRegistry;
    SIPA_FACTORY = _sipaFactory;
  }

  function supportsInterface(bytes4 interfaceID) public pure override returns (bool) {
    return interfaceID == type(IExtendedResolver).interfaceId || super.supportsInterface(interfaceID);
  }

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

    uint256 resolverOperatorVersion = IOxidePortal(resolverOperator.oxidePortal).ROLLUP_VERSION();
    if (resolverOperatorVersion != user.rollupVersion) {
      revert Errors.Resolver__RollupVersionMismatch(resolverOperatorVersion, user.rollupVersion);
    }
  }

  function resolve(bytes calldata name, bytes calldata data) external view override returns (bytes memory) {
    bytes32 nameHash = _extractNameHash(data);
    (, AccountMetadataRegistry.ResolverOperator memory resolverOperator) = _loadResolutionRecords(nameHash);

    string[] memory urls = new string[](1);
    urls[0] = resolverOperator.url;

    bytes memory callData = abi.encodeWithSelector(ResolverV2.resolve.selector, name, data);
    revert OffchainLookup(address(this), urls, callData, this.resolveWithProof.selector, abi.encode(nameHash));
  }

  function _extractNameHash(bytes calldata data) internal pure returns (bytes32) {
    if (data.length != 36) revert Errors.Resolver__MalformedResolveData();
    // forge-lint: disable-next-line(unsafe-typecast)
    bytes4 selector = bytes4(data);
    if (selector != ADDR_SELECTOR) revert Errors.Resolver__UnsupportedResolverFunction(selector);
    return bytes32(data[4:36]);
  }

  function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
    bytes32 nameHash = abi.decode(extraData, (bytes32));
    (AccountMetadataRegistry.UserRecord memory user, AccountMetadataRegistry.ResolverOperator memory resolverOperator) =
      _loadResolutionRecords(nameHash);

    Response memory r = _decodeResponse(response);
    _requireDayInWindow(r.day);

    uint256[2] memory v = [r.vx, r.vy];

    bytes memory prefix = _transcriptPrefix(nameHash, resolverOperator.bn254KeyG1, user.bn254Key);

    uint256[2] memory p = HashToG1.hashToG1(_indexMessage(prefix, r.day, r.nonce), OxideConstants.DST_INDEX);
    if (p[0] == 0 && p[1] == 0) revert Errors.ResolverV2__IndexPointAtInfinity();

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

    if (sipa != r.expectedSIPA) revert Errors.Resolver__SIPAMismatch(r.expectedSIPA, sipa);

    return abi.encode(sipa);
  }

  function _requireDayInWindow(uint32 day) internal view {
    uint256 earliestDay = (block.timestamp - DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    uint256 latestDay = (block.timestamp + DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    if (day < earliestDay || day > latestDay) {
      // forge-lint: disable-next-line(unsafe-typecast)
      revert Errors.Resolver__StaleProof(day, uint32(block.timestamp / SECONDS_PER_DAY));
    }
  }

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
      true
    );
  }

  function _decodeResponse(bytes calldata response) internal pure returns (Response memory r) {
    if (response.length != RESPONSE_BYTES) revert Errors.ResolverV2__MalformedResponse(response.length);
    (r.vx, r.vy, r.c, r.z, r.day, r.nonce, r.expectedSIPA) =
      abi.decode(response, (uint256, uint256, uint256, uint256, uint32, uint32, address));
    if (r.nonce >= OxideConstants.MAX_NONCE) revert Errors.ResolverV2__NonceOutOfRange(r.nonce);
  }

  function _transcriptPrefix(
    bytes32 node,
    AccountMetadataRegistry.G1Point memory a1,
    AccountMetadataRegistry.G2Point memory b2
  ) internal view returns (bytes memory) {
    return abi.encodePacked(block.chainid, address(NAME_REGISTRY), node, a1.x, a1.y, b2.xIm, b2.xRe, b2.yIm, b2.yRe);
  }

  function _indexMessage(bytes memory prefix, uint32 day, uint32 nonce) internal pure returns (bytes memory) {
    return abi.encodePacked(prefix, day, nonce);
  }

  function _proofContext(bytes memory prefix, uint256[2] memory p, uint256[2] memory v, Response memory r)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encodePacked(prefix, p[0], p[1], v[0], v[1], r.day, r.nonce, r.expectedSIPA);
  }

  function _pairingKey(AccountMetadataRegistry.G2Point memory b2) internal pure returns (uint256[4] memory) {
    return [b2.xRe, b2.xIm, b2.yRe, b2.yIm];
  }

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
